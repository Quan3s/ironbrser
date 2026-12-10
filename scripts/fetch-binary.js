'use strict';

const {ensureBinary} = require('../src/binary');

const force = process.argv.includes('--force');

ensureBinary({force})
  .then(binary => {
    console.log('[fetch-binary] ready:', binary);
  })
  .catch(error => {
    console.error('[fetch-binary] failed:', error.message);
    process.exit(1);
  });
