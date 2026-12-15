/** Skenario halaman unggah TikTok tiruan, dipakai tes berskenario dan E2E. */
export type Scenario = {
    audiences?: string[];
    onPost?: 'accept' | 'reload' | 'silent' | 'captcha' | 'warning';
    upload?: 'ok' | 'never' | 'captcha';
    login?: boolean;
    sticky?: boolean;
};

export const uploadHtml = (s: Scenario) => `<!doctype html><meta charset="utf-8"><body>
<input type="file" accept="video/*">
<div id="form" hidden>
  <div id="status">Uploading 10%</div>
  <div id="caption" contenteditable="true">upload</div>
  <h3>Who can see this post</h3>
  <button type="button" id="who">Everyone</button>
  <div id="list" role="listbox" hidden>${(s.audiences ?? ['Everyone', 'Friends', 'Only you']).map((a) => `<div role="option">${a}</div>`).join('')}</div>
  <button type="button" data-e2e="post_video_button" disabled>Post</button>
</div>
<script>
const $ = (q) => document.querySelector(q);
const dialog = (text) => { const d = document.createElement('div'); d.setAttribute('role', 'dialog'); d.textContent = text; document.body.append(d); };
$('input').onchange = () => {
  $('#form').hidden = false;
  if (${JSON.stringify(s.upload ?? 'ok')} === 'captcha') return dialog('Drag the slider to verify to continue');
  if (${JSON.stringify(s.upload ?? 'ok')} === 'ok') setTimeout(() => { $('#status').textContent = 'Uploaded'; $('[data-e2e]').disabled = false; }, 100);
};
$('#who').onclick = () => { $('#list').hidden = false; };
for (const o of document.querySelectorAll('[role=option]')) o.onclick = () => { if (!${!!s.sticky}) $('#who').textContent = o.textContent; $('#list').hidden = true; };
$('[data-e2e]').onclick = async () => {
  const mode = ${JSON.stringify(s.onPost ?? 'accept')};
  if (mode === 'captcha') return dialog('Verify to continue');
  if (mode === 'warning') return dialog('Continue to post? Your content may be restricted');
  const sent = { caption: $('#caption').innerText, audience: $('#who').textContent, file: $('input').files[0].size };
  await fetch('/tiktok/web/project/post/v1/', { method: 'POST', body: JSON.stringify(sent) });
  // seperti SPA (alamat berganti di tempat) atau pemuatan halaman baru (jawaban POST bisa terbuang)
  if (mode === 'accept') history.pushState({}, '', '/tiktokstudio/content');
  if (mode === 'reload') location.href = '/tiktokstudio/content';
};
</script>`;
