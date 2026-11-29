import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getMessages } from './i18n';
import type { CancellationLike, ExtensionConfig, ResolvedUiLanguage } from './types';

export const MAX_CLI_STDOUT_CHARS = 512 * 1024;
export const MAX_CLI_STDERR_CHARS = 128 * 1024;

const CMD_UNSAFE_CHAR_PATTERN = /[&|<>^%!"\r\n\0]/;

/**
 * 解決済みのコマンド実行情報
 */
export interface ResolvedCommand {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

/**
 * プロバイダー実行時のエラー種別
 */
export type CopilotErrorKind = 'not_found' | 'model_unavailable' | 'auth' | 'timeout' | 'other';

/**
 * エラー種別を保持するプロバイダー共通エラー
 */
export class ProviderError extends Error {
  readonly kind: CopilotErrorKind;

  constructor(kind: CopilotErrorKind, message: string) {
    super(message);
    this.name = 'ProviderError';
    this.kind = kind;
  }
}

/**
 * ユーザーによるキャンセルを表すエラー
 */
export class CancelledError extends Error {
  constructor() {
    super('Operation cancelled.');
    this.name = 'CancelledError';
  }
}

/**
 * 拡張機能の設定から Copilot CLI の起動引数配列を組み立てる
 */
export function buildCopilotArgs(config: ExtensionConfig): string[] {
  const args = [
    '-s',
    '--stream',
    'off',
    '--no-color',
    '--disable-builtin-mcps',
    '--no-custom-instructions',
    '--no-ask-user',
    '--no-auto-update'
  ];

  const model = config.model.trim() || 'fusion';
  args.push('--model', model);

  const reasoningEffort = config.reasoningEffort.trim();
  if (reasoningEffort.length > 0) {
    args.push('--reasoning-effort', reasoningEffort);
  }

  return args;
}

/**
 * Copilot CLI のエラー出力から種別と表示言語に応じたメッセージを決定する
 */
export function classifyCopilotErrorDetail(
  stderr: string,
  stdout: string,
  error?: NodeJS.ErrnoException,
  lang: ResolvedUiLanguage = 'ja'
): { kind: CopilotErrorKind; message: string } {
  const m = getMessages(lang);

  if (error?.code === 'ENOENT') {
    return {
      kind: 'not_found',
      message: m.cliNotFound
    };
  }

  const combined = `${stderr}\n${stdout}`.trim();

  if (
    /is not recognized as an internal or external command/i.test(combined) ||
    /内部コマンドまたは外部コマンド/.test(combined) ||
    /command not found/i.test(combined) ||
    /no such file or directory/i.test(combined)
  ) {
    return {
      kind: 'not_found',
      message: m.cliNotFound
    };
  }

  if (/no supported model available/i.test(combined) || /model .* is not available/i.test(combined)) {
    return {
      kind: 'model_unavailable',
      message: m.modelUnavailable
    };
  }

  if (/not logged in|unauthorized|authentication|401/i.test(combined)) {
    return {
      kind: 'auth',
      message: m.cliAuthFailed
    };
  }

  if (combined.length > 0) {
    return {
      kind: 'other',
      message: `${m.cliFailedPrefix}: ${combined}`
    };
  }

  if (error?.message) {
    return {
      kind: 'other',
      message: `${m.cliFailedPrefix}: ${error.message}`
    };
  }

  return {
    kind: 'other',
    message: `${m.cliFailedPrefix}.`
  };
}

/**
 * エラーメッセージ文字列のみを返す互換ヘルパー
 */
export function classifyCopilotError(
  stderr: string,
  stdout: string,
  error?: NodeJS.ErrnoException,
  lang: ResolvedUiLanguage = 'ja'
): string {
  return classifyCopilotErrorDetail(stderr, stdout, error, lang).message;
}

/**
 * 指定パスが通常のファイルとして存在するか確認する
 */
function isExistingFile(candidatePath: string): boolean {
  try {
    return fs.statSync(candidatePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Windows 環境で実行可能ファイルのフルパスを探索する
 */
function resolveWindowsExecutable(cliPath: string, env: NodeJS.ProcessEnv): string | undefined {
  const hasPathSeparator = cliPath.includes('/') || cliPath.includes('\\') || /^[a-zA-Z]:/.test(cliPath);
  const pathextRaw = env.PATHEXT || '.COM;.EXE;.BAT;.CMD';
  const extensions = path.win32.extname(cliPath)
    ? ['']
    : pathextRaw
        .split(';')
        .map((ext) => ext.trim())
        .filter((ext) => ext.length > 0);

  if (hasPathSeparator) {
    const base = path.win32.resolve(cliPath);
    for (const ext of extensions) {
      const candidate = `${base}${ext}`;
      if (isExistingFile(candidate)) {
        return candidate;
      }
    }
    return undefined;
  }

  const pathEnv = env.PATH || env.Path || '';
  const dirs = pathEnv
    .split(path.win32.delimiter)
    .map((dir) => dir.trim())
    .filter((dir) => dir.length > 0);

  for (const dir of dirs) {
    const base = path.win32.join(dir, cliPath);
    for (const ext of extensions) {
      const candidate = `${base}${ext}`;
      if (isExistingFile(candidate)) {
        return candidate;
      }
    }
  }

  return undefined;
}

/**
 * cmd.exe /c に渡すトークンを必要に応じてダブルクォートで囲む
 */
function quoteCmdToken(value: string, forceQuote: boolean): string {
  if (forceQuote || /[\s()[\]{}^=;!'+,`~]/.test(value)) {
    return `"${value}"`;
  }
  return value;
}

/**
 * シェル経由の実行を避けつつ、Windows の .cmd/.bat ラッパーにも対応したコマンド情報を解決する
 */
export function resolveCopilotCommand(
  cliPath: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): ResolvedCommand {
  const trimmed = cliPath.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) {
    throw new ProviderError('other', 'Invalid CLI path.');
  }

  if (platform !== 'win32') {
    return { command: trimmed, args };
  }

  const resolvedPath = resolveWindowsExecutable(trimmed, env);
  if (!resolvedPath) {
    // 未検出時はそのまま返し、shell: false の spawn で ENOENT として処理する
    return { command: trimmed, args };
  }

  const ext = path.win32.extname(resolvedPath).toLowerCase();
  if (ext === '.cmd' || ext === '.bat') {
    if (CMD_UNSAFE_CHAR_PATTERN.test(resolvedPath) || args.some((arg) => CMD_UNSAFE_CHAR_PATTERN.test(arg))) {
      throw new ProviderError('other', 'Unsafe characters detected in command arguments.');
    }

    const commandLine = `"${[quoteCmdToken(resolvedPath, true), ...args.map((arg) => quoteCmdToken(arg, false))].join(' ')}"`;
    return {
      command: env.ComSpec || env.COMSPEC || 'cmd.exe',
      args: ['/d', '/s', '/c', commandLine],
      windowsVerbatimArguments: true
    };
  }

  return { command: resolvedPath, args };
}

/**
 * Copilot CLI を非対話モードで実行し、標準入力からプロンプトを渡して応答を返す
 */
export function runCopilotCli(
  prompt: string,
  cwd: string,
  config: ExtensionConfig,
  token?: CancellationLike,
  lang: ResolvedUiLanguage = 'ja',
  options?: { maxStdoutChars?: number; maxStderrChars?: number }
): Promise<string> {
  if (token?.isCancellationRequested) {
    return Promise.reject(new CancelledError());
  }

  const m = getMessages(lang);
  const args = buildCopilotArgs(config);
  const maxStdoutChars = options?.maxStdoutChars ?? MAX_CLI_STDOUT_CHARS;
  const maxStderrChars = options?.maxStderrChars ?? MAX_CLI_STDERR_CHARS;

  let resolved: ResolvedCommand;
  try {
    resolved = resolveCopilotCommand(config.cliPath, args);
  } catch (err) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }

  return new Promise((resolve, reject) => {
    const child = spawn(resolved.command, resolved.args, {
      cwd,
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: resolved.windowsVerbatimArguments,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let outputLimitExceeded = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      cancelDisposable?.dispose();
    };

    const finishReject = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    const finishResolve = (output: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(output);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
      finishReject(new ProviderError('timeout', m.cliTimeout(config.timeoutSeconds)));
    }, config.timeoutSeconds * 1000);

    const cancelDisposable = token?.onCancellationRequested(() => {
      cancelled = true;
      child.kill();
      finishReject(new CancelledError());
    });

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (chunk: string) => {
      if (outputLimitExceeded) {
        return;
      }
      if (stdout.length + chunk.length > maxStdoutChars) {
        outputLimitExceeded = true;
        child.kill();
        finishReject(new ProviderError('other', `${m.cliFailedPrefix}: CLI output exceeded ${maxStdoutChars} characters.`));
        return;
      }
      stdout += chunk;
    });

    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < maxStderrChars) {
        stderr += chunk.slice(0, maxStderrChars - stderr.length);
      }
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (cancelled || timedOut || outputLimitExceeded) {
        return;
      }
      const detail = classifyCopilotErrorDetail(stderr, stdout, err, lang);
      finishReject(new ProviderError(detail.kind, detail.message));
    });

    child.on('close', (code) => {
      if (cancelled || timedOut || outputLimitExceeded) {
        return;
      }
      if (code === 0) {
        finishResolve(stdout);
        return;
      }
      const detail = classifyCopilotErrorDetail(stderr, stdout, undefined, lang);
      finishReject(new ProviderError(detail.kind, detail.message));
    });

    // Windows のコマンドライン長制限を回避するため、標準入力経由でプロンプトを送信する
    child.stdin.on('error', () => {
      // 子プロセスが早期終了した場合の EPIPE を握りつぶし、close イベント側でエラーを処理する
    });
    child.stdin.write(prompt, 'utf8');
    child.stdin.end();
  });
}
