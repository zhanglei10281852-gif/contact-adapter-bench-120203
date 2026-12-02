// 现场设备客户端：对接 field-sim.mjs。
// 两台设备各用独立状态文件、各自的序号与回证键；wire 有 object 与 lines 两种。
// 业务凭据只按 (设备 source, 回证 key) 去重，绝不按设备序号去重。

export class DeviceError extends Error {
  constructor(status, message, body) {
    super(message);
    this.name = 'DeviceError';
    this.status = status;
    this.body = body;
  }
}

export class BootConflict extends DeviceError {
  constructor(boot) {
    super(409, '设备已重启到新一代次', { boot });
    this.name = 'BootConflict';
    this.newBoot = boot;
  }
}

export class FieldDevice {
  constructor(baseUrl, { device } = {}) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.device = device;
    this.boot = device?.boot ?? null;
    this.after = 0;
  }

  async request(method, path, body) {
    const res = await fetch(this.baseUrl + path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = null;
    if (text) {
      try { parsed = JSON.parse(text); } catch { /* lines 响应在调用处解析 */ }
    }
    if (!res.ok) {
      if (res.status === 409 && parsed && Number.isInteger(parsed.boot)) throw new BootConflict(parsed.boot);
      throw new DeviceError(res.status, parsed?.error ?? `设备返回 ${res.status}`, parsed);
    }
    return { status: res.status, body: parsed, text };
  }

  // GET /device：连接和来源/代次以此为准，序号、回证键仅在本设备内有意义。
  async identify() {
    const { body } = await this.request('GET', '/device');
    this.device = body;
    this.boot = body.boot; // 重启后用这里发现新代次
    return body;
  }

  // GET /events：按 boot + after 游标拉取。
  // object 响应为 { device, boot, records }；lines 响应每行 [seq,kind,key,minute,payload]。
  async fetchEvents({ limit = 16 } = {}) {
    if (this.boot == null) await this.identify();
    const path = `/events?boot=${this.boot}&after=${this.after}&limit=${limit}`;
    const res = await this.request('GET', path);
    let rows;
    if (this.device.wire === 'lines') {
      rows = res.text.trim() === '' ? [] : res.text.trim().split('\n').map(line => {
        const [seq, kind, key, minute, payload] = JSON.parse(line);
        return { seq, kind, key, minute, payload };
      });
    } else {
      rows = res.body.records;
    }
    if (rows.length) this.after = rows[rows.length - 1].seq;
    return rows;
  }

  // 从新设备（或重启后）重新建立游标，旧代未重送的事件不在这里补——以工作台自家夹簿为准。
  async resetCursor(boot) {
    this.boot = boot;
    this.after = 0;
  }

  // POST /commands：新请求 202 accepted；同 id 重试 200 返回原状态；冲突 409。
  async sendCommand({ id, verb, subject }) {
    const { status, body } = await this.request('POST', '/commands', { id, verb, subject });
    return { retried: status === 200, record: body };
  }

  async listCommands() {
    const { body } = await this.request('GET', '/commands'); // 该端点两台设备都返回 JSON
    return body.records;
  }

  // 面板属于演练输入：业务侧只观察，回证必须匹配已接受的动作/对象。
  async panelReport(key, command) {
    const body = command === undefined ? { key } : { key, command };
    return (await this.request('POST', '/panel/report', body)).body;
  }

  async panelReboot() {
    const { body } = await this.request('POST', '/panel/reboot', {});
    await this.resetCursor(body.boot);
    return body;
  }
}

// 把任意设备行统一成工作台内部的事件形状，source 绑定设备，序号保留但不作为业务身份。
export function normalizeRow(row, deviceSource) {
  return {
    device: deviceSource,
    seq: row.seq,
    key: row.key,
    minute: row.minute,
    kind: row.kind,
    payload: row.payload,
  };
}
