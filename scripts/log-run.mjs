/**
 * `node scripts/log-run.mjs <команда…>` — запускает команду как обычно (вывод — в терминал, Ctrl+C работает),
 * а копию вывода без цветов дописывает в `.astro/terminal.log` с отметкой времени и командой.
 *
 * Зачем: dev, вотчеры и скрипты запускает владелец в своём терминале (WebStorm), а лог нужен Claude,
 * чтобы видеть ошибки сборки и вотчера, не прося их копировать. Файл в .astro/ — не в git.
 * Больше 2 МБ — начинается заново.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOG = path.join(ROOT, '.astro', 'terminal.log');
const MAX_SIZE = 2 * 1024 * 1024;
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g;

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error('Использование: node scripts/log-run.mjs <команда> [аргументы…]');
  process.exit(1);
}

fs.mkdirSync(path.dirname(LOG), { recursive: true });
if (fs.existsSync(LOG) && fs.statSync(LOG).size > MAX_SIZE) fs.rmSync(LOG);
const log = fs.createWriteStream(LOG, { flags: 'a' });
const stamp = () => new Date().toLocaleString('sv-SE');
log.write(`\n===== ${stamp()} $ ${[command, ...args].join(' ')}\n`);

const child = spawn(command, args, {
  cwd: process.cwd(),
  // Цвета в терминале остаются: вывод идёт через трубу, а не TTY
  env: { ...process.env, FORCE_COLOR: process.env.FORCE_COLOR ?? '1' },
  stdio: ['inherit', 'pipe', 'pipe'],
});
const tee = (out) => (chunk) => {
  out.write(chunk);
  log.write(chunk.toString().replace(ANSI_RE, ''));
};
child.stdout.on('data', tee(process.stdout));
child.stderr.on('data', tee(process.stderr));

// Ctrl+C получает и дочерний процесс (общая группа); сами не выходим — ждём, пока он завершится
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal));

child.on('error', (error) => {
  log.write(`\n===== ${stamp()} не запустилось: ${error.message}\n`);
  console.error(error.message);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  log.end(`===== ${stamp()} завершено: ${signal ?? `код ${code}`}\n`, () => process.exit(code ?? 1));
});
