// 把 client/ 下的静态文件打包成 deno/assets.js，供 Deno Deploy 直接从内存返回
const fs = require('fs');
const path = require('path');

const CLIENT = path.join(__dirname, '..', 'client');
const OUT = path.join(__dirname, '..', 'deno', 'assets.js');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

const files = fs.readdirSync(CLIENT).filter((f) => MIME[path.extname(f)]);
const map = {};
for (const f of files) {
  map['/' + f] = { body: fs.readFileSync(path.join(CLIENT, f), 'utf8'), type: MIME[path.extname(f)] };
}

const src = `// 由 tools/build-deno-assets.js 生成，勿手改\nexport const ASSETS = ${JSON.stringify(map, null, 0)};\n`;
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, src, 'utf8');
console.log('assets.js 生成完成：', Object.keys(map).join(', '), '大小', (src.length / 1024).toFixed(1) + 'KB');
