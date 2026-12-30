import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const steps = [
  {name: 'Build production bundle (vite build)', cmd: npmCmd, args: ['run', 'build']},
  {name: 'Baseline unit & API tests', cmd: process.execPath, args: ['--test', 'tests/date.test.js', 'tests/booking.api.test.js', 'tests/safety.api.test.js']},
  {name: 'Release Gate checks (5 gates, isolated temp DBs)', cmd: process.execPath, args: ['--test', 'tests/release-gate.test.js']},
];

console.log('====================================================');
console.log('  RELEASE GATE — KIEM TRA TRUOC KHI DUA WEB LEN MANG');
console.log('====================================================\n');

let failedSteps = 0;

for (const step of steps) {
  console.log(`>>> [RUN] ${step.name}`);
  const result = spawnSync(step.cmd, step.args, {
    cwd: projectRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32' && step.cmd.endsWith('.cmd'),
  });
  if (result.status !== 0) {
    failedSteps += 1;
    console.log(`<<< [FAIL] ${step.name} (exit ${result.status})\n`);
  } else {
    console.log(`<<< [PASS] ${step.name}\n`);
  }
}

console.log('====================================================');
if (failedSteps === 0) {
  console.log('  KET QUA CONG KIEM: PASS — DU DIEU KIEN CHO LEN');
  console.log('====================================================');
  process.exit(0);
} else {
  console.log(`  KET QUA CONG KIEM: FAIL (${failedSteps} buoc truot) — CHUA CHO LEN`);
  console.log('====================================================');
  process.exit(1);
}
