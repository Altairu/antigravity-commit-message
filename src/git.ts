import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type * as vscode from 'vscode';
import { CancelledError } from './copilotCli';
import type { CancellationLike, DiffSource, ExtensionConfig, GitContext, GitExtensionExports, GitRepository } from './types';

const MAX_META_OUTPUT_CHARS = 512 * 1024;
const MAX_GIT_STDERR_CHARS = 64 * 1024;
const MAX_INSTRUCTIONS_CHARS = 4000;
const MAX_UNTRACKED_FILES = 20;
const MAX_UNTRACKED_FILE_CHARS = 4000;
const MAX_UNTRACKED_FILE_BYTES = MAX_UNTRACKED_FILE_CHARS * 4;
const MAX_INSTRUCTIONS_FILE_BYTES = MAX_INSTRUCTIONS_CHARS * 4;

/**
 * キャンセルが要求されている場合に CancelledError を投げる
 */
function throwIfCancelled(token?: CancellationLike): void {
  if (token?.isCancellationRequested) {
    throw new CancelledError();
  }
}

/**
 * NUL 区切りのパス一覧を配列へ変換する
 */
export function parseNullSeparatedPaths(output: string, maxItems?: number): string[] {
  const entries = output.split('\0').filter((entry) => entry.length > 0);
  return maxItems !== undefined ? entries.slice(0, maxItems) : entries;
}

/**
 * 対象パスがリポジトリルート配下に収まっているか判定する
 */
export function isPathWithinRoot(
  rootRealPath: string,
  targetPath: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const normalizedRoot = pathImpl.resolve(rootRealPath);
  const normalizedTarget = pathImpl.resolve(targetPath);

  const comparableRoot = platform === 'win32' ? normalizedRoot.toLowerCase() : normalizedRoot;
  const comparableTarget = platform === 'win32' ? normalizedTarget.toLowerCase() : normalizedTarget;

  const rel = pathImpl.relative(comparableRoot, comparableTarget);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${pathImpl.sep}`) && !pathImpl.isAbsolute(rel);
}

/**
 * ファイルの先頭から指定バイト数までを読み込む
 */
async function readFileHead(filePath: string, maxBytes: number): Promise<{ buffer: Buffer; truncated: boolean }> {
  if (maxBytes <= 0) {
    return { buffer: Buffer.alloc(0), truncated: true };
  }

  const handle = await fs.open(filePath, 'r');
  try {
    const readLimit = maxBytes + 1;
    const buffer = Buffer.allocUnsafe(readLimit);
    let totalRead = 0;

    while (totalRead < readLimit) {
      const { bytesRead } = await handle.read(buffer, totalRead, readLimit - totalRead, totalRead);
      if (bytesRead === 0) {
        break;
      }
      totalRead += bytesRead;
    }

    if (totalRead > maxBytes) {
      return { buffer: buffer.subarray(0, maxBytes), truncated: true };
    }
    return { buffer: buffer.subarray(0, totalRead), truncated: false };
  } finally {
    await handle.close();
  }
}

/**
 * 未追跡の新規ファイル内容を統一 diff 風のテキストに整形する
 */
export function formatUntrackedFileDiff(filePath: string, content: string, forceTruncated = false): string {
  const normalized = content.replace(/\r\n/g, '\n');
  const isTruncated = forceTruncated || normalized.length > MAX_UNTRACKED_FILE_CHARS;
  const body = normalized.length > MAX_UNTRACKED_FILE_CHARS ? normalized.slice(0, MAX_UNTRACKED_FILE_CHARS) : normalized;
  const lines = body.split('\n').map((line) => `+${line}`);
  if (isTruncated) {
    lines.push('+... (ファイルが大きいため以降の行を省略しました)');
  }

  return [
    `diff --git a/${filePath} b/${filePath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${filePath}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines
  ].join('\n');
}

/**
 * 除外パターンを git diff 用のパススペック配列へ変換する
 */
export function buildExcludePathspecs(patterns: string[]): string[] {
  const cleaned = patterns
    .map((pattern) => pattern.trim())
    .filter((pattern) => pattern.length > 0);

  if (cleaned.length === 0) {
    return [];
  }

  return ['--', '.', ...cleaned.map((pattern) => `:(exclude)${pattern}`)];
}

/**
 * 差分文字列が上限を超える場合、改行境界を考慮して切り詰める
 */
export function truncateDiff(diff: string, maxChars: number): { text: string; truncated: boolean } {
  if (maxChars <= 0 || diff.length <= maxChars) {
    return { text: diff, truncated: false };
  }

  const slice = diff.slice(0, maxChars);
  const lastNewline = slice.lastIndexOf('\n');
  const cutIndex = lastNewline > Math.floor(maxChars * 0.7) ? lastNewline : maxChars;
  const notice = '\n\n... (差分が大きいため以降の行を省略しました)';

  return {
    text: `${diff.slice(0, cutIndex)}${notice}`,
    truncated: true
  };
}

/**
 * git コマンドをストリーミングで実行して標準出力を返す
 * 出力上限に達した場合はその時点でプロセスを終了し、取得済みデータのみ返す
 */
function runGitCommand(
  args: string[],
  cwd: string,
  maxOutputChars?: number,
  token?: CancellationLike
): Promise<string> {
  if (token?.isCancellationRequested) {
    return Promise.reject(new CancelledError());
  }

  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.quotepath=false', '-c', 'core.safecrlf=false', ...args], {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let reachedLimit = false;
    let cancelled = false;

    const cleanup = (): void => {
      cancelDisposable?.dispose();
    };

    const finishResolve = (output: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(output);
    };

    const finishReject = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    const cancelDisposable = token?.onCancellationRequested(() => {
      cancelled = true;
      child.kill();
      finishReject(new CancelledError());
    });

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (chunk: string) => {
      if (reachedLimit || cancelled) {
        return;
      }
      stdout += chunk;
      if (maxOutputChars !== undefined && maxOutputChars > 0 && stdout.length > maxOutputChars) {
        reachedLimit = true;
        const truncated = stdout.slice(0, maxOutputChars);
        child.kill();
        finishResolve(truncated);
      }
    });

    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < MAX_GIT_STDERR_CHARS) {
        stderr += chunk.slice(0, MAX_GIT_STDERR_CHARS - stderr.length);
      }
    });

    child.on('error', (error: NodeJS.ErrnoException) => {
      if (reachedLimit || cancelled) {
        return;
      }
      const stderrText = stderr.trim();
      const detail = stderrText ? `${error.message} (${stderrText})` : error.message;
      finishReject(new Error(`git ${args[0] ?? ''} の実行に失敗しました: ${detail}`));
    });

    child.on('close', (code) => {
      if (cancelled) {
        return;
      }
      if (reachedLimit || code === 0) {
        finishResolve(stdout);
        return;
      }
      const stderrText = stderr.trim();
      const detail = stderrText
        ? `exit code ${code ?? 'unknown'} - ${stderrText}`
        : `exit code ${code ?? 'unknown'}`;
      finishReject(new Error(`git ${args[0] ?? ''} の実行に失敗しました: ${detail}`));
    });
  });
}

/**
 * 実行エラーを無視して git コマンドを実行し、失敗時は空文字を返す
 */
async function tryRunGitCommand(
  args: string[],
  cwd: string,
  maxOutputChars?: number,
  token?: CancellationLike
): Promise<string> {
  try {
    return await runGitCommand(args, cwd, maxOutputChars, token);
  } catch (error) {
    if (error instanceof CancelledError) {
      throw error;
    }
    return '';
  }
}

/**
 * VS Code 組み込み Git 拡張から対象リポジトリを解決する
 */
export async function resolveGitRepository(sourceControl?: vscode.SourceControl): Promise<GitRepository | undefined> {
  // テスト環境で vscode モジュールを読み込まないよう、実行時に取得する
  const vscodeApi = require('vscode') as typeof import('vscode');
  const gitExtension = vscodeApi.extensions.getExtension<GitExtensionExports>('vscode.git');

  if (!gitExtension) {
    throw new Error('VS Code の組み込み Git 拡張が見つかりません。');
  }

  const exports = gitExtension.isActive ? gitExtension.exports : await gitExtension.activate();
  const gitApi = exports.getAPI(1);
  const repositories = gitApi.repositories;

  if (repositories.length === 0) {
    throw new Error('開かれている Git リポジトリが見つかりません。');
  }

  if (sourceControl?.rootUri) {
    const targetPath = sourceControl.rootUri.fsPath;
    const matched = repositories.find((repo) => repo.rootUri.fsPath === targetPath);
    if (matched) {
      return matched;
    }
  }

  if (repositories.length === 1) {
    return repositories[0];
  }

  const picked = await vscodeApi.window.showQuickPick(
    repositories.map((repo) => ({
      label: path.basename(repo.rootUri.fsPath) || repo.rootUri.fsPath,
      description: repo.rootUri.fsPath,
      repo
    })),
    {
      placeHolder: 'コミットメッセージを生成するリポジトリを選択してください'
    }
  );

  return picked?.repo;
}

/**
 * リポジトリ内の規約ファイルを読み込んで結合する
 */
async function readInstructionFiles(
  repoRootReal: string,
  files: string[],
  token?: CancellationLike
): Promise<string> {
  const chunks: string[] = [];
  let totalLength = 0;

  for (const relativePath of files) {
    throwIfCancelled(token);

    const trimmed = relativePath.trim();
    if (!trimmed || path.isAbsolute(trimmed)) {
      continue;
    }

    const candidatePath = path.resolve(repoRootReal, trimmed);
    if (!isPathWithinRoot(repoRootReal, candidatePath)) {
      continue;
    }

    try {
      const realPath = await fs.realpath(candidatePath);
      if (!isPathWithinRoot(repoRootReal, realPath)) {
        continue;
      }

      const stat = await fs.stat(realPath);
      if (!stat.isFile()) {
        continue;
      }

      const remaining = MAX_INSTRUCTIONS_CHARS - totalLength;
      if (remaining <= 0) {
        break;
      }

      const { buffer } = await readFileHead(realPath, Math.min(MAX_INSTRUCTIONS_FILE_BYTES, remaining * 4));
      const normalized = buffer.toString('utf8').trim();
      if (!normalized) {
        continue;
      }

      const body = normalized.length > remaining ? normalized.slice(0, remaining) : normalized;
      chunks.push(`# ${trimmed}\n${body}`);
      totalLength += body.length;
    } catch (error) {
      if (error instanceof CancelledError) {
        throw error;
      }
      // ファイルが存在しない場合はスキップする
    }
  }

  return chunks.join('\n\n');
}

/**
 * コミットメッセージ生成に必要な Git コンテキストを収集する
 */
export async function collectGitContext(
  repoRoot: string,
  config: ExtensionConfig,
  token?: CancellationLike
): Promise<GitContext> {
  throwIfCancelled(token);
  const repoRootReal = await fs.realpath(repoRoot).catch(() => path.resolve(repoRoot));

  const excludeSpecs = buildExcludePathspecs(config.excludePatterns);
  const maxDiffReadChars = config.maxDiffChars + 4096;

  let source: DiffSource = 'staged';
  let stat = (
    await runGitCommand(['diff', '--cached', '--stat', ...excludeSpecs], repoRoot, MAX_META_OUTPUT_CHARS, token)
  ).trim();
  let rawDiff = await runGitCommand(['diff', '--cached', ...excludeSpecs], repoRoot, maxDiffReadChars, token);

  // ステージング差分が空で、未ステージフォールバックが有効な場合のみ未ステージ差分と未追跡ファイルを取得する
  if (!rawDiff.trim() && config.fallbackToUnstaged) {
    const unstagedStat = (
      await runGitCommand(['diff', '--stat', ...excludeSpecs], repoRoot, MAX_META_OUTPUT_CHARS, token)
    ).trim();
    const unstagedDiff = await runGitCommand(['diff', ...excludeSpecs], repoRoot, maxDiffReadChars, token);

    const untrackedOutput = await tryRunGitCommand(
      ['ls-files', '-z', '--others', '--exclude-standard', ...excludeSpecs],
      repoRoot,
      MAX_META_OUTPUT_CHARS,
      token
    );
    const untrackedFiles = parseNullSeparatedPaths(untrackedOutput, MAX_UNTRACKED_FILES);

    const untrackedDiffs: string[] = [];
    const untrackedStatLines: string[] = [];
    let remainingDiffChars = Math.max(0, maxDiffReadChars - unstagedDiff.trim().length);

    for (const relPath of untrackedFiles) {
      throwIfCancelled(token);
      if (remainingDiffChars <= 0) {
        break;
      }

      if (path.isAbsolute(relPath)) {
        continue;
      }

      const fullPath = path.resolve(repoRootReal, relPath);
      if (!isPathWithinRoot(repoRootReal, fullPath)) {
        continue;
      }

      try {
        const lstat = await fs.lstat(fullPath);
        if (lstat.isSymbolicLink() || !lstat.isFile()) {
          continue;
        }

        const maxBytes = Math.min(MAX_UNTRACKED_FILE_BYTES, remainingDiffChars * 4);
        const { buffer, truncated: headTruncated } = await readFileHead(fullPath, maxBytes);

        // NUL バイトを含む場合はバイナリファイルとみなして中身をスキップする
        if (buffer.includes(0)) {
          untrackedStatLines.push(` ${relPath} | (binary untracked file)`);
          continue;
        }

        const content = buffer.toString('utf8');
        const formatted = formatUntrackedFileDiff(relPath, content, headTruncated);
        untrackedDiffs.push(formatted);
        untrackedStatLines.push(` ${relPath} | (new untracked file)`);
        remainingDiffChars -= formatted.length;
      } catch (error) {
        if (error instanceof CancelledError) {
          throw error;
        }
        // 読み込みに失敗したファイルはスキップする
      }
    }

    const combinedDiff = [unstagedDiff.trim(), ...untrackedDiffs].filter((part) => part.length > 0).join('\n\n');
    if (combinedDiff.length > 0) {
      source = 'unstaged';
      stat = [unstagedStat, ...untrackedStatLines].filter((part) => part.length > 0).join('\n');
      rawDiff = combinedDiff;
    }
  }

  throwIfCancelled(token);
  const { text: diff, truncated: diffTruncated } = truncateDiff(rawDiff.trim(), config.maxDiffChars);
  const branchName = (await tryRunGitCommand(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot, undefined, token)).trim();

  let recentCommits: string[] = [];
  if (config.recentCommitsCount > 0) {
    const logOutput = await tryRunGitCommand(
      ['log', '-n', String(config.recentCommitsCount), '--pretty=format:%s'],
      repoRoot,
      undefined,
      token
    );
    recentCommits = logOutput
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  const instructionsText = await readInstructionFiles(repoRootReal, config.instructionFiles, token);

  return {
    branchName,
    recentCommits,
    instructionsText,
    stat,
    diff,
    diffTruncated,
    source
  };
}
