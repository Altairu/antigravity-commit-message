import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { CancelledError } from '../src/copilotCli';
import {
  buildExcludePathspecs,
  collectGitContext,
  formatUntrackedFileDiff,
  isPathWithinRoot,
  parseNullSeparatedPaths,
  truncateDiff
} from '../src/git';
import type { ExtensionConfig } from '../src/types';

const execFileAsync = promisify(execFile);

/**
 * テスト用の標準設定を生成する
 */
function createGitTestConfig(overrides: Partial<ExtensionConfig> = {}): ExtensionConfig {
  return {
    uiLanguage: 'auto',
    provider: 'copilot-cli',
    cliPath: 'copilot',
    model: 'fusion',
    reasoningEffort: '',
    apiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiModel: 'gemini-3.5-flash-lite',
    language: 'ja',
    style: 'conventional',
    includeBody: false,
    customInstructions: '',
    instructionFiles: [],
    recentCommitsCount: 5,
    maxDiffChars: 24000,
    excludePatterns: [],
    fallbackToUnstaged: true,
    timeoutSeconds: 60,
    ...overrides
  };
}

describe('buildExcludePathspecs', () => {
  it('空配列や空白のみの要素を無視して正しいパススペックを返すこと', () => {
    assert.deepEqual(buildExcludePathspecs([]), []);
    assert.deepEqual(buildExcludePathspecs(['', '   ']), []);
    assert.deepEqual(buildExcludePathspecs(['package-lock.json', ' *.min.js ']), [
      '--',
      '.',
      ':(exclude)package-lock.json',
      ':(exclude)*.min.js'
    ]);
  });
});

describe('truncateDiff', () => {
  it('上限以下の差分はそのまま返し truncated が false になること', () => {
    const diff = 'line1\nline2\nline3';
    const result = truncateDiff(diff, 100);
    assert.equal(result.text, diff);
    assert.equal(result.truncated, false);
  });

  it('上限を超える差分は改行境界で切り詰められ注記が付くこと', () => {
    const diff = `${'a'.repeat(80)}\n${'b'.repeat(80)}\n${'c'.repeat(80)}`;
    const result = truncateDiff(diff, 100);
    assert.equal(result.truncated, true);
    assert.match(result.text, /\.\.\. \(差分が大きいため以降の行を省略しました\)$/);
    assert.ok(result.text.startsWith('a'.repeat(80)));
  });
});

describe('formatUntrackedFileDiff', () => {
  it('新規ファイルの内容を統一 diff 風のテキストに整形すること', () => {
    const formatted = formatUntrackedFileDiff('src/new.ts', 'const a = 1;\r\nconst b = 2;');
    assert.match(formatted, /^diff --git a\/src\/new\.ts b\/src\/new\.ts/m);
    assert.match(formatted, /^new file mode 100644$/m);
    assert.match(formatted, /^\+const a = 1;$/m);
    assert.match(formatted, /^\+const b = 2;$/m);
  });

  it('サイズ上限を超える新規ファイルは切り詰めて省略注記を付けること', () => {
    const longContent = 'x'.repeat(5000);
    const formatted = formatUntrackedFileDiff('src/large.txt', longContent);
    assert.match(formatted, /\+\.\.\. \(ファイルが大きいため以降の行を省略しました\)/);
  });
});

describe('parseNullSeparatedPaths', () => {
  it('NUL 区切り文字列から前後の空白や改行を保持したままパス一覧を取り出せること', () => {
    const output = ' leading-space.txt\0dir/line1\nline2.txt\0trailing.txt \0\0';
    assert.deepEqual(parseNullSeparatedPaths(output), [
      ' leading-space.txt',
      'dir/line1\nline2.txt',
      'trailing.txt '
    ]);
    assert.deepEqual(parseNullSeparatedPaths(output, 2), [' leading-space.txt', 'dir/line1\nline2.txt']);
  });
});

describe('isPathWithinRoot', () => {
  it('ルート配下のみ true を返し、脱出パスやルート自身は false を返すこと', () => {
    assert.equal(isPathWithinRoot('/repo', '/repo/src/index.ts', 'linux'), true);
    assert.equal(isPathWithinRoot('/repo', '/repo', 'linux'), false);
    assert.equal(isPathWithinRoot('/repo', '/repo/../outside.txt', 'linux'), false);
    assert.equal(isPathWithinRoot('/repo', '/repo2/file.txt', 'linux'), false);

    assert.equal(isPathWithinRoot('C:\\Repo', 'C:\\repo\\docs\\guide.md', 'win32'), true);
    assert.equal(isPathWithinRoot('C:\\Repo', 'C:\\outside.md', 'win32'), false);
    assert.equal(isPathWithinRoot('C:\\Repo', 'D:\\Repo\\file.txt', 'win32'), false);
  });
});

describe('collectGitContext', () => {
  it('キャンセル済みトークンを渡すと即座に CancelledError を投げること', async () => {
    const token = {
      isCancellationRequested: true,
      onCancellationRequested: () => ({ dispose: () => {} })
    };

    await assert.rejects(
      () => collectGitContext(process.cwd(), createGitTestConfig(), token),
      (err: unknown) => err instanceof CancelledError
    );
  });

  it('リポジトリ外の規約ファイルや巨大未追跡ファイル・先頭空白ファイルを安全に処理すること', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'git-context-test-'));
    const repoDir = path.join(baseDir, 'repo');
    const outsideSecretPath = path.join(baseDir, 'outside-secret.md');

    try {
      await fs.mkdir(repoDir, { recursive: true });
      await fs.writeFile(outsideSecretPath, 'SECRET_OUTSIDE_CONTENT', 'utf8');
      await fs.writeFile(path.join(repoDir, 'RULES.md'), 'INSIDE_RULE_CONTENT', 'utf8');

      await execFileAsync('git', ['init'], { cwd: repoDir });
      await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
      await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
      await fs.writeFile(path.join(repoDir, 'init.txt'), 'init\n', 'utf8');
      await execFileAsync('git', ['add', 'init.txt'], { cwd: repoDir });
      await execFileAsync('git', ['commit', '-m', 'chore: init'], { cwd: repoDir });

      // 巨大ファイルと先頭空白付き未追跡ファイルを作成する
      await fs.writeFile(path.join(repoDir, 'huge.txt'), 'A'.repeat(200 * 1024), 'utf8');
      await fs.writeFile(path.join(repoDir, ' leading.txt'), 'hello leading\n', 'utf8');

      // シンボリックリンク作成が可能な環境であればリンク経由の読み出し抑止も検証する
      let symlinkCreated = false;
      try {
        await fs.symlink(outsideSecretPath, path.join(repoDir, 'link-rule.md'));
        await fs.symlink(outsideSecretPath, path.join(repoDir, 'link-untracked.txt'));
        symlinkCreated = true;
      } catch {
        // Windows で開発者モード等が無効な場合はシンボリックリンク作成をスキップする
      }

      const context = await collectGitContext(
        repoDir,
        createGitTestConfig({
          instructionFiles: ['../outside-secret.md', outsideSecretPath, 'link-rule.md', 'RULES.md']
        })
      );

      assert.match(context.instructionsText, /INSIDE_RULE_CONTENT/);
      assert.doesNotMatch(context.instructionsText, /SECRET_OUTSIDE_CONTENT/);
      assert.match(context.diff, /\+\.\.\. \(ファイルが大きいため以降の行を省略しました\)/);
      assert.match(context.diff, / leading\.txt/);
      if (symlinkCreated) {
        assert.doesNotMatch(context.diff, /SECRET_OUTSIDE_CONTENT/);
      }
    } finally {
      await fs.rm(baseDir, { recursive: true, force: true });
    }
  });
});
