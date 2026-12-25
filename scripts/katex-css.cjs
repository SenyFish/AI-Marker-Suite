const fs = require('node:fs');
const path = require('node:path');

function inlineKatexCSS() {
    const KATEX_CSS_PATH = path.resolve(__dirname, '../node_modules/katex/dist/katex.min.css');
    const css = fs.readFileSync(KATEX_CSS_PATH, 'utf8').replace(
        /src:url\(fonts\/(KaTeX_[\w-]+\.woff2)\) format\("woff2"\)[^;}]+/g,
        (_, font) => {
            const data = fs.readFileSync(path.join(path.dirname(KATEX_CSS_PATH), 'fonts', font));
            return 'src:url(data:font/woff2;base64,' + data.toString('base64') + ') format("woff2")';
        }
    );
    if (!css.includes('data:font/woff2;base64,') || /url\((?!data:)/i.test(css)) {
        throw new Error('KaTeX 字体未完整内联，请检查依赖版本和 CSS');
    }
    return css;
}

module.exports = { inlineKatexCSS };
