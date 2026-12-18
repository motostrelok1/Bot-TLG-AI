import { resolve } from 'node:path';
import { loadConfig } from './config/config.ts';
import { Store } from './storage/store.ts';
import { ingestFixture } from './sources/fixture.ts';
import { botApi, TelegramTestSource } from './sources/telegram-test.ts';

function parseArgs(args: string[]) {
  const result = { config: 'config.example.json', db: 'var/mvp.sqlite', fixture: 'tests/fixtures/messages.json', telegramTest: false, confirm: false, once: false };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--telegram-test') result.telegramTest = true;
    else if (flag === '--confirm-synthetic') result.confirm = true;
    else if (flag === '--once') result.once = true;
    else if (flag === '--config' || flag === '--db' || flag === '--fixture') {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error('Argument value missing: ' + flag);
      if (flag === '--config') result.config = value;
      else if (flag === '--db') result.db = value;
      else result.fixture = value;
    } else throw new Error('Unknown CLI option');
  }
  return result;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig(resolve(args.config));
  if (config.mode === 'telegram_test' && (!args.telegramTest || !args.confirm)) throw new Error('Telegram test requires --telegram-test --confirm-synthetic and local configuration');
  if (config.mode === 'fixture' && args.telegramTest) throw new Error('Telegram test cannot run in fixture mode');
  const store = new Store(args.db === ':memory:' ? args.db : resolve(args.db), config);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    if (config.mode === 'fixture') {
      const counts = ingestFixture(store, resolve(args.fixture));
      console.log(JSON.stringify({ mode: 'fixture', counts, storage: store.stats() }));
    } else {
      if (store.paused) { console.log(JSON.stringify({ mode: 'telegram_test', paused: true })); return; }
      const token = process.env[config.telegram.bot_token_env] ?? '';
      const source = new TelegramTestSource(config, store, botApi(token), args.confirm);
      await source.checkAccess(controller.signal);
      do {
        const counts = await source.pollOnce(controller.signal);
        console.log(JSON.stringify({ mode: 'telegram_test', counts, storage: store.stats() }));
      } while (!args.once && !controller.signal.aborted);
    }
  } catch (err) { if (!controller.signal.aborted) throw err; }
  finally {
    store.close();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}
main().catch(err => {
  // Never print stack, paths, tokens, messages, or raw provider responses.
  console.error(JSON.stringify({ error: 'stage1_failed', detail: err instanceof Error && /^(Invalid configuration:|Invalid event:|Cannot read\/parse|Fixture must|Telegram |Cannot verify Telegram|Allowlist entry|Bot is not confirmed|No allowed synthetic|Explicit synthetic|System paused|Test source permission changed|Invalid Telegram|Argument value missing:|Unknown CLI option|Telegram test requires|Telegram test cannot|TELEGRAM_BOT_TOKEN|Unsupported database schema|Source ID cannot change)/.test(err.message) ? err.message : 'internal_error' }));
  process.exitCode = 1;
});
