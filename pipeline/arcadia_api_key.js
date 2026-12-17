'use strict';

function requireArcadiaApiKey() {
  const key = process.env.ARCADIA_API_KEY?.trim();
  if (!key) {
    throw new Error('Defina ARCADIA_API_KEY para consultar a Pinnacle.');
  }
  return key;
}

module.exports = { requireArcadiaApiKey };
