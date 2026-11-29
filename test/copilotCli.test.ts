import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildCopilotArgs,
  classifyCopilotError,
  classifyCopilotErrorDetail,
  ProviderError,
  resolveCopilotCommand,
  runCopilotCli
} from '../src/copilotCli';
import type { ExtensionConfig } from '../src/types';

/**
 * テスト用の標準設定を生成する
 */
function createConfig(overrides: Partial<ExtensionConfig> = {}): ExtensionConfig {
  return {
    uiLanguage: 'auto',
    provider: 'copilot-cli',
    cliPath: 'copilot',
    model: '',
    reasoningEffort: '',
    apiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiModel: 'gemini-2.5-flash',
    language: 'ja',
    style: 'conventional',
    includeBody: false,
    customInstructions: '',
    instructionFiles: [],
    recentCommitsCount: 10,
    maxDiffChars: 24000,
    excludePatterns: [],
    fallbackToUnstaged: false,
    timeoutSeconds: 60,
    ...overrides
  };
}

describe('buildCopilotArgs', () => {
  it('既定設定ではモデルに fusion を指定して返すこと', () => {
    const args = buildCopilotArgs(createConfig());
    assert.deepEqual(args, [
      '-s',
      '--stream',
      'off',
      '--no-color',
      '--disable-builtin-mcps',
      '--no-custom-instructions',
      '--no-ask-user',
      '--no-auto-update',
      '--model',
      'fusion'
    ]);
  });

  it('model と reasoningEffort が指定された場合に引数へ追加されること', () => {
    const args = buildCopilotArgs(createConfig({ model: 'gpt-5-mini', reasoningEffort: 'low' }));
    assert.ok(args.includes('--model'));
    assert.ok(args.includes('gpt-5-mini'));
    assert.ok(args.includes('--reasoning-effort'));
    assert.ok(args.includes('low'));
  });
});

describe('classifyCopilotError', () => {
  it('ENOENT の場合に CLI 未検出の案内メッセージを返すこと', () => {
    const err = Object.assign(new Error('spawn copilot ENOENT'), { code: 'ENOENT' });
    const detail = classifyCopilotErrorDetail('', '', err);
    assert.equal(detail.kind, 'not_found');
    assert.match(detail.message, /copilot CLI が見つかりません/);
  });

  it('Windows や POSIX シェルのコマンド未検出エラーを not_found として分類すること', () => {
    const winDetail = classifyCopilotErrorDetail(
      "'copilot' is not recognized as an internal or external command,",
      ''
    );
    assert.equal(winDetail.kind, 'not_found');

    const posixDetail = classifyCopilotErrorDetail('sh: 1: copilot: command not found', '');
    assert.equal(posixDetail.kind, 'not_found');
  });

  it('No supported model available の場合にプラン制限等の詳細案内を返すこと', () => {
    const detail = classifyCopilotErrorDetail('Error: No supported model available', '');
    assert.equal(detail.kind, 'model_unavailable');
    assert.match(detail.message, /Copilot CLI で利用可能なモデルが見つかりませんでした/);
    assert.match(detail.message, /OpenAI 互換 API/);
  });

  it('認証エラーの場合にログイン案内を返すこと', () => {
    const message = classifyCopilotError('401 Unauthorized', '');
    assert.match(message, /認証に失敗しました/);
  });

  it('英語モードでは英語のエラーメッセージを返すこと', () => {
    const detail = classifyCopilotErrorDetail('Error: No supported model available', '', undefined, 'en');
    assert.equal(detail.kind, 'model_unavailable');
    assert.match(detail.message, /No supported Copilot CLI model was found/);
  });
});

describe('resolveCopilotCommand', () => {
  it('POSIX 環境ではそのままコマンドと引数を返し windowsVerbatimArguments を付けないこと', () => {
    const resolved = resolveCopilotCommand('copilot', ['--model', 'fusion'], 'linux', {});
    assert.equal(resolved.command, 'copilot');
    assert.deepEqual(resolved.args, ['--model', 'fusion']);
    assert.equal(resolved.windowsVerbatimArguments, undefined);
  });

  it('Windows 環境でシェルメタ文字入り cliPath を渡しても cmd.exe に展開されないこと', () => {
    const resolved = resolveCopilotCommand('copilot & echo injected', ['--model', 'fusion'], 'win32', {
      PATH: '',
      PATHEXT: '.COM;.EXE;.BAT;.CMD'
    });
    assert.equal(resolved.command, 'copilot & echo injected');
    assert.equal(resolved.windowsVerbatimArguments, undefined);
  });

  it('Windows 環境で実在する .cmd ラッパーを検出した場合に cmd.exe /d /s /c へ変換すること', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-cmd-test-'));
    try {
      const cmdPath = path.join(tmpDir, 'mock-copilot.cmd');
      await fs.writeFile(cmdPath, '@echo off\r\necho ok\r\n', 'utf8');

      const resolved = resolveCopilotCommand('mock-copilot', ['--model', 'fusion'], 'win32', {
        PATH: tmpDir,
        PATHEXT: '.CMD;.EXE',
        ComSpec: 'C:\\Windows\\System32\\cmd.exe'
      });

      assert.equal(resolved.command, 'C:\\Windows\\System32\\cmd.exe');
      assert.equal(resolved.windowsVerbatimArguments, true);
      assert.equal(resolved.args[0], '/d');
      assert.equal(resolved.args[1], '/s');
      assert.equal(resolved.args[2], '/c');
      assert.ok(resolved.args[3].toLowerCase().includes(cmdPath.toLowerCase()));

      assert.throws(
        () =>
          resolveCopilotCommand('mock-copilot', ['--model', 'fusion & calc'], 'win32', {
            PATH: tmpDir,
            PATHEXT: '.CMD'
          }),
        (err: unknown) => err instanceof ProviderError && err.kind === 'other'
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('runCopilotCli', () => {
  it('シェルメタ文字を含む cliPath は実行されず not_found エラーになること', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-run-test-'));
    try {
      const markerPath = path.join(tmpDir, 'injected.txt');
      const config = createConfig({ cliPath: `copilot & echo pwn > "${markerPath}"` });

      await assert.rejects(
        () => runCopilotCli('diff', tmpDir, config),
        (err: unknown) => err instanceof ProviderError && err.kind === 'not_found'
      );

      await assert.rejects(() => fs.stat(markerPath));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('stdout が設定上限を超えた場合は中断して ProviderError を返すこと', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-limit-test-'));
    try {
      const scriptPath = path.join(tmpDir, 'spam.js');
      await fs.writeFile(scriptPath, 'process.stdout.write("x".repeat(4096));\n', 'utf8');

      let cliPath: string;
      if (process.platform === 'win32') {
        cliPath = path.join(tmpDir, 'spam.cmd');
        await fs.writeFile(cliPath, `@echo off\r\n"${process.execPath}" "${scriptPath}"\r\n`, 'utf8');
      } else {
        cliPath = path.join(tmpDir, 'spam.sh');
        await fs.writeFile(cliPath, `#!/bin/sh\n"${process.execPath}" "${scriptPath}"\n`, 'utf8');
        await fs.chmod(cliPath, 0o755);
      }

      const config = createConfig({ cliPath });
      await assert.rejects(
        () => runCopilotCli('diff', process.cwd(), config, undefined, 'ja', { maxStdoutChars: 512 }),
        (err: unknown) => err instanceof ProviderError && /exceeded 512/.test(err.message)
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
