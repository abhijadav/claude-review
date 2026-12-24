const { execFileSync } = require('child_process');

const DOWNLOAD = { git: 'https://git-scm.com/downloads', node: 'https://nodejs.org/en/download' };

// True when the program can be started from PATH.
function available(program) {
  try {
    execFileSync(program, ['--version'], { stdio: 'ignore', timeout: 10000 });
    return true;
  } catch {
    return false;
  }
}

module.exports = { available, DOWNLOAD };
