// Chromium uses NUL-delimited JSON on its inherited descriptors 3 and 4.
// A single reply (especially the base64 screenshot) can span many chunks.
async function* messages(stream) {
  let remainder = '';
  for await (const chunk of stream.setEncoding('utf8')) {
    const parts = chunk.split('\0');
    parts[0] = remainder + parts[0];
    remainder = parts.pop();
    for (const message of parts) yield JSON.parse(message);
  }
}

export async function capturePoster(child, html) {
  const input = child.stdio[3];
  const output = child.stdio[4];
  const replies = messages(output);
  input.on('error', error => output.destroy(error));
  let id = 0, sessionId;

  // Serialize commands and ignore unrelated browser notifications.
  async function send(method, params = {}) {
    input.write(JSON.stringify({id: ++id, method, params, sessionId}) + '\0');
    while (true) {
      const {done, value} = await replies.next();
      if (done) throw new Error('Browser disconnected');
      if (value.id !== id) continue;
      if (value.error) throw new Error('Browser rejected ' + method);
      return value.result;
    }
  }

  try {
    const {targetId} = await send('Target.createTarget', {url: 'about:blank'});
    const target = await send('Target.attachToTarget', {targetId, flatten: true});
    sessionId = target.sessionId;
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1122, height: 2048, deviceScaleFactor: 1, mobile: false,
    });
    const {frameTree} = await send('Page.getFrameTree');
    await send('Page.setDocumentContent', {frameId: frameTree.frame.id, html});
    const {result} = await send('Runtime.evaluate', {
      awaitPromise: true, returnByValue: true,
      expression: `Promise.all([document.fonts.ready, ...Array.from(document.images, image => image.decode())])
        .then(() => document.fonts.check('16px DM') && document.fonts.check('16px Space')
          && document.querySelectorAll('rect[data-hour]').length === 24)`,
    });
    if (result.value !== true) throw new Error('Incomplete poster');
    const {data} = await send('Page.captureScreenshot', {format: 'png'});
    sessionId = undefined;
    await send('Browser.close');
    return Buffer.from(data, 'base64');
  } finally {
    input.destroy();
    output.destroy();
  }
}
