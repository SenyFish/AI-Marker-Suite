const fs = require('node:fs');
const path = require('node:path');

module.exports = ['core/ai-engine.js', 'offline/providers.js']
    .map(file => fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8'))
    .join('\n');
