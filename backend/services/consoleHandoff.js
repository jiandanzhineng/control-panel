// Bind once at composition time; consumers do not import the backend entry
// point or initialize a second console. Synchronous entry points fail closed.
let owner;

function bind(service) {
  owner = service;
}

function assertReleased() {
  if (!owner?.ownsOutputs()) return;
  throw Object.assign(new Error('控制台停机尚未确认，请先在控制台停止设备'), {
    status: 409, code: 'FREE_CONSOLE_BUSY',
  });
}

async function prepare({ firmware = false } = {}) {
  if (!owner?.ownsOutputs()) return;
  try {
    await owner.prepareTakeover();
  } catch (error) {
    if (!firmware) throw error;
    // Failed writes remain reported by the console. Firmware keeps priority.
  }
  if (!firmware) assertReleased();
}

module.exports = { bind, assertReleased, prepare };
