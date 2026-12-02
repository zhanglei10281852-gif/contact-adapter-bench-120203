// 端到端演练入口：启动两台现场模拟器（独立状态文件），工作台通过实际 HTTP 接口派工。
//
//   node demo.mjs                # 过渡夹路线（默认，现行工艺认可的两种存放之一）
//   node demo.mjs --in-place     # 原位夹持交班路线
//
// 输出每一步的夹簿结论：试读、交接、释放闸门、双点凭证、位置三态与恢复视图。

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { FieldDevice } from './field-client.mjs';
import { Workbench, PIN_BENCH, STAGING, TICKET_STATUS } from './workbench.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const inPlace = process.argv.includes('--in-place');

function log(title, body) {
  console.log('\n— ' + title);
  console.log(typeof body === 'string' ? body : JSON.stringify(body, null, 2));
}

async function openSim(configName, stateFile, children) {
  const child = spawn(process.execPath, [join(root, 'field-sim.mjs'), join(root, 'inputs', configName), stateFile], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.push(child);
  const lines = createInterface({ input: child.stdout });
  const [line] = await once(lines, 'line');
  return JSON.parse(line).url;
}

async function main() {
  const temp = await mkdtemp(join(tmpdir(), 'contact-demo-'));
  const children = [];
  try {
    const pinUrl = await openSim('station-a.json', join(temp, 'a.json'), children);
    const stagingUrl = await openSim('station-b.json', join(temp, 'b.json'), children);
    const pin = new FieldDevice(pinUrl);
    const staging = new FieldDevice(stagingUrl);
    const input = JSON.parse(await readFile(join(root, 'inputs', 'case.json'), 'utf8'));
    const bench = await Workbench.create({ input, stateFile: join(temp, 'ledger.json') });
    await bench.connect(PIN_BENCH, pin, { station: 'S' });
    await bench.connect(STAGING, staging);

    log('派工资料吸收完成（工序牌沿用旧编号）', {
      tickets: Object.keys(bench.state.tickets),
      stationSHead: bench.state.stations.S.head,
      lateOldReportKeptButUnbound: Object.values(bench.state.evidence).filter(e => e.late).map(e => e.id),
    });

    // 接班签收 + 用旧单点承诺结清 one
    bench.handover('one-A', 'night-crew', 17);
    bench.closeStep('one-A', 17);
    log('签收并结清 one-A', bench.readTicket('one-A'));

    if (inPlace) {
      log('原位交班排程（S 一直留到 two 接得上，B 的换头前短读排不进）', bench.planInPlace(19));
      log('模件 A 位置', bench.partLocation('A'));
    } else {
      log('过渡夹路线排程', bench.planKeeper(19));

      // 没有过渡夹实收时，放松被闸门拦下
      await bench.dispatch(pin, { id: 'loosen-A', verb: 'loosen', subject: 'A' });
      try {
        await bench.observe(pin, 'loosen', 'loosen-A');
      } catch (error) {
        log('释放闸门拦截（按钮/受理不提前释放原台）', { code: error.code, message: error.message });
      }

      // 过渡夹独立接住，原台才放松
      await bench.dispatch(staging, { id: 'recv-A', verb: 'receive', subject: 'A' });
      await bench.observe(staging, 'same-5', 'recv-A');
      await bench.observe(pin, 'loosen', 'loosen-A');
      log('过渡夹实收后原台放松', { location: bench.partLocation('A'), stationS: bench.state.stationsState.S });

      // 新姿态试读：旧单点证据与新直读分开，双点凭证只认真试读
      await bench.dispatch(pin, { id: 'trial-A', verb: 'trial', subject: 'A' });
      await bench.observe(pin, 'pin-pq', 'trial-A');
      log('新姿态试读与旧证据分离', bench.verifyNext('A', 'reseat-A', 30));
      bench.closeStep('two-A', 30);

      // 放回、交下一站
      await bench.dispatch(staging, { id: 'out-A', verb: 'release', subject: 'A' });
      await bench.observe(staging, 'clamp-out', 'out-A');
      bench.dispatchOut('A', 32);
      log('two-A 结清并交下一站', {
        ticket: bench.readTicket('two-A'),
        location: bench.partLocation('A'),
      });
    }

    log('掉线恢复视图（未做工序、定位证明、开工方）', bench.recover());
    log('工序牌读回示例 one-A（旧编号/姿态/接头代次保留）', bench.readTicket('one-A'));
  } finally {
    for (const child of children) child.kill();
    await Promise.all(children.map(child => once(child, 'exit').catch(() => {})));
    await rm(temp, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
