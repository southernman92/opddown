'use strict';
const { execFileSync } = require('child_process');
const path = require('path');

/** commit ของโค้ดที่รันอยู่ (7 ตัวอักษร) ใช้เทียบเวอร์ชันระหว่างเซิร์ฟเวอร์ สสจ. กับ sender ของ รพ. */
function gitVersion(dir = path.join(__dirname, '..')) {
  if (process.env.APP_VERSION) return process.env.APP_VERSION;
  try {
    return execFileSync('git', ['-c', `safe.directory=${dir}`, 'rev-parse', '--short=7', 'HEAD'], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 })
      .toString()
      .trim();
  } catch {
    return 'unknown';
  }
}

module.exports = { gitVersion };
