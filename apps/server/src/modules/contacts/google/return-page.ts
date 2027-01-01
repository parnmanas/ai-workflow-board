import type { GoogleReturn } from './contact-google.service';

const WORDS = {
  ko: {
    title: '구글 주소록 연결', ask: '이 구글 주소록을 아래 AWB 계정에 연결할까요?', connect: '연결', back: 'AWB로 돌아가기', done: '연결했습니다. AWB로 돌아가면 사람들이 들어오고 있습니다.',
    allowed: '허용했습니다. AWB로 돌아가면 구글에서 바뀔 것을 먼저 보여 드립니다.', write_denied: '구글에서 허락하지 않았습니다. AWB는 전처럼 읽기만 합니다.',
    write_scope: '연락처를 수정하는 권한이 빠졌습니다. 다시 허용하면서 그 칸을 켜 주세요.', write_account: '다른 구글 계정입니다. AWB에 연결한 계정으로 다시 허용해 주세요.',
    expired: '시간이 지나 연결하지 못했습니다. AWB에서 다시 시작하세요.', denied: '구글에서 허락하지 않아 연결하지 않았습니다.', scope: '연락처 보기 권한이 빠졌습니다. 다시 연결하면서 그 칸을 켜 주세요.',
    client: '관리자가 넣은 구글 클라이언트 값이 맞지 않습니다.', failed: '구글에 연결하지 못했습니다. 잠시 뒤 다시 해 보세요.',
  },
  en: {
    title: 'Connect Google Contacts', ask: 'Connect these Google contacts to the AWB account below?', connect: 'Connect', back: 'Back to AWB', done: 'Connected. Your people are on their way into AWB.',
    allowed: 'Allowed. Back in AWB you first see everything that would change at Google.', write_denied: 'Google was not allowed to. AWB only reads, as before.',
    write_scope: 'The permission to edit contacts was left out. Allow it again and tick it.', write_account: 'This is another Google account. Allow it with the account that is connected to AWB.',
    expired: 'This took too long. Start again in AWB.', denied: 'Google was not allowed to share the contacts, so nothing was connected.', scope: 'The permission to see contacts was left out. Connect again and tick it.',
    client: 'The Google client values entered by the administrator are wrong.', failed: 'Could not connect to Google. Try again in a moment.',
  },
  ja: {
    title: 'Google連絡先の接続', ask: 'このGoogle連絡先を次のAWBアカウントに接続しますか？', connect: '接続', back: 'AWBに戻る', done: '接続しました。AWBに戻ると連絡先の取り込みが始まっています。',
    allowed: '許可しました。AWBに戻ると、Googleで変わる内容を先に確認できます。', write_denied: 'Googleで許可されませんでした。AWBはこれまでどおり読み取りだけを行います。',
    write_scope: '連絡先を編集する権限がありません。もう一度許可し、その項目にチェックを入れてください。', write_account: '別のGoogleアカウントです。AWBに接続したアカウントでもう一度許可してください。',
    expired: '時間が経ちすぎたため接続できませんでした。AWBでもう一度始めてください。', denied: 'Googleで許可されなかったため、接続しませんでした。', scope: '連絡先を見る権限がありません。もう一度接続し、その項目にチェックを入れてください。',
    client: '管理者が入力したGoogleクライアントの値が正しくありません。', failed: 'Googleに接続できませんでした。少し待ってからもう一度お試しください。',
  },
  zh: {
    title: '连接 Google 通讯录', ask: '要把这个 Google 通讯录连接到下面的 AWB 账号吗？', connect: '连接', back: '返回 AWB', done: '已连接。返回 AWB，联系人正在导入。',
    allowed: '已允许。返回 AWB 后，会先显示 Google 中将要更改的内容。', write_denied: 'Google 未获授权。AWB 仍然只读取。',
    write_scope: '缺少编辑通讯录的权限。请重新允许并勾选该项。', write_account: '这是另一个 Google 账号。请用已连接到 AWB 的账号重新允许。',
    expired: '时间过长，未能连接。请在 AWB 中重新开始。', denied: 'Google 未获授权，因此没有连接。', scope: '缺少查看通讯录的权限。请重新连接并勾选该项。',
    client: '管理员填写的 Google 客户端信息不正确。', failed: '无法连接 Google。请稍后再试。',
  },
};
const escape = (text: string) => text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

/** The page of a browser that does not know AWB: the one the Android app opens Google in. It needs no script. */
export function returnPage(result: GoogleReturn, languages: string): string {
  const asked = [result.locale, ...languages.split(',')].map(language => language.trim().slice(0, 2).toLowerCase()).find((language): language is keyof typeof WORDS => Object.hasOwn(WORDS, language)) ?? 'en';
  const words = WORDS[asked];
  const body = result.step === 'ask'
    ? `<p>${words.ask}</p><p class="who">${escape(result.account)}</p><form method="post" action="/api/contacts/google/confirm"><input type="hidden" name="state" value="${escape(result.state)}"><input type="hidden" name="pass" value="${escape(result.pass)}"><button>${words.connect}</button></form>`
    : `<p>${result.step === 'failed' ? words[result.reason] : result.write ? words.allowed : words.done}</p><a href="/contacts">${words.back}</a>`;
  return `<!doctype html><html lang="${asked}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${words.title}</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:26rem;margin:12vh auto 0;padding:0 20px;word-break:keep-all}h1{font-size:1.25rem}.who{font-weight:600;overflow-wrap:anywhere}button,a{display:inline-block;min-height:44px;padding:10px 20px;border:0;border-radius:8px;background:#2563eb;color:#fff;font:inherit;text-decoration:none;cursor:pointer;box-sizing:border-box}</style>
<h1>${words.title}</h1>${body}</html>`;
}
