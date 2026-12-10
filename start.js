'use strict';

const config = require('./src/config');
const {ensureBinary} = require('./src/binary');
const {createServer} = require('./src/server');

(async () => {
  const binary = await ensureBinary();
  const server = createServer({binary});

  server.listen(config.port, () => {
    console.log(`[ironbrser] listening on :${config.port} (payload storage: ${config.payloadStorage})`);
  });
})().catch(error => {
  console.error('[ironbrser] fatal:', error);
  process.exit(1);
});
