'use strict';
const fs = require('fs');
const path = process.argv[2];

process.send({ type: 'progress', value: 20 });
const raw = fs.readFileSync(path, 'utf8');
process.send({ type: 'progress', value: 40 });
const data = JSON.parse(raw);
process.send({ type: 'progress', value: 60 });

const A = [];
const total = data.G.length;
for (let j = 0; j < total; j++) {
  const [t, v] = data.G[j];
  const q = (t + ' ' + v.map(x => [x[0], ...x[2], x[3], x[1]].join(' ')).join(' ')).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  A.push({ t, v, q });
  if (j % 2000 === 0) process.send({ type: 'progress', value: 60 + Math.round((j / total) * 30) });
}
process.send({ type: 'progress', value: 95 });

const sections = ['All Games', 'Game Ports', 'Browser Games', 'Recompiled Games'];
const tabs = sections.map((name, i) => A.filter(a => !i || a.v.some(x => x[7].includes(i - 1))));

process.send({ type: 'done', data, tabs });
