'use strict';
// 偽ツールのエントリ(雛形)。sandbox.js が __TAG__ を置き換えて各ツールのフォルダに置く。
// 受け取った引数を ASCII だけの JSON で出し(端末の文字コードに左右されない)、先頭が --exit N なら
// その終了コードで終わる。tag は、どのコピー・どのツールのスクリプトが走ったかを見分けるため。
const args = process.argv.slice(2);
const ascii = JSON.stringify({ tag: '__TAG__', args }).replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
console.log(ascii);
if (args[0] === '--exit') process.exitCode = Number(args[1]);
