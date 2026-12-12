// 画面の下の Google AdSense 広告（Web 版だけ）。ID を入れるまでは何も表示しない（場所も取らない）。
// AdSense の管理画面で発行した「広告ユニットの ID」を ADSENSE_SLOT に入れると表示される。
// 発行者 ID（ca-pub-…）は公開される値なので、コードに置いてよい。
const ADSENSE_CLIENT: string = 'ca-pub-0807456611167337';
const ADSENSE_SLOT: string = '2269631493'; // 広告ユニットの ID（数字）。AdSense の「広告」→「広告ユニットごと」で作る

/** この時間たっても広告が届かなければ、あきらめて枠ごと消す */
const GIVE_UP_MS = 15_000;

// 広告を出さない人（作者・関係者）。公開リポジトリなので、メールアドレスは置かず SHA-256 のハッシュだけを置く。
// 足す時: node -e "console.log(require('crypto').createHash('sha256').update('メール').digest('hex'))"
const ADS_OFF_HASHES = [
  'e4617358e71ba0ee7eb211cf970afa87782efa2a02154751db58cc676195e6db',
  '40f0d370ebbb24990979a0d3a6e1ec10ac4b9d3b5ef5dbcd2bdfd4c2bec76755',
  'c1c6b6a911297e56908c55eb181b5e344ce9a64f7609b48a8b7e8051241c0da9',
  '4387d70cb8472d78b4b82336c09e2e6aaf0443f1e15ed8938459cf90f3e34ece',
];
const ADS_OFF_KEY = 'ads-off';
const ADS_OFF_EVENT = 'ads-off-changed';

function adsOffStored(): boolean {
  try {
    return localStorage.getItem(ADS_OFF_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * ログインしたアカウントが広告を出さない人かを調べ、端末に覚える（いま出ている広告も消す）。
 * 渡す関数は、認証つきで fetch するもの。メールは、ログインの権限（drive.file）のままドライブの about から得る
 */
export async function checkAdsAllowlist(authFetch: (url: string) => Promise<Response>): Promise<void> {
  try {
    const res = await authFetch('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)');
    const email = ((await res.json()) as { user?: { emailAddress?: string } }).user?.emailAddress;
    if (!email) return;
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email.trim().toLowerCase()));
    const hash = Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
    const off = ADS_OFF_HASHES.includes(hash);
    if (off === adsOffStored()) return;
    if (off) localStorage.setItem(ADS_OFF_KEY, '1');
    else localStorage.removeItem(ADS_OFF_KEY);
    window.dispatchEvent(new Event(ADS_OFF_EVENT));
  } catch {
    // 調べられなくても、広告の出し方はそのまま
  }
}

declare global {
  interface Window {
    adsbygoogle?: unknown[];
  }
}

/**
 * 下のメニューの真上に広告を置く。Android アプリ（Google Play 版の TWA。`.in-app`）の中では出さない
 * （AdSense はウェブサイト向けで、アプリ内の広告は AdMob の扱いのため）。markAndroidApp() の後に呼ぶ。
 * 広告の高さは --ad-h に入れ、シート・パネル・地図のボタンがその上に出るようにする。
 * 広告を読み出せない時（広告ブロッカー・オフラインなどでスクリプトが読めない、配信なし "unfilled"、
 * 一定時間たっても届かない、push の例外）は、空白の枠を残さず、広告の DOM ごと取り除く
 */
export function initAds(): void {
  if (!ADSENSE_CLIENT || !ADSENSE_SLOT) return;
  if (document.documentElement.classList.contains('in-app') || adsOffStored()) return;

  const banner = document.createElement('aside');
  banner.className = 'ad-banner';
  banner.setAttribute('aria-label', 'Advertisement');
  const ins = document.createElement('ins');
  ins.className = 'adsbygoogle';
  ins.dataset.adClient = ADSENSE_CLIENT;
  ins.dataset.adSlot = ADSENSE_SLOT;
  ins.style.cssText = 'display:inline-block;width:320px;height:50px';
  banner.append(ins);
  document.body.append(banner);

  const root = document.documentElement.style;
  const sync = () => root.setProperty('--ad-h', `${banner.offsetHeight}px`);
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(sync);
  observer?.observe(banner);

  let timer = 0;
  const giveUp = () => {
    window.removeEventListener(ADS_OFF_EVENT, onAdsOff);
    observer?.disconnect();
    status.disconnect();
    window.clearTimeout(timer);
    banner.remove();
    root.removeProperty('--ad-h');
  };
  const onAdsOff = () => {
    if (adsOffStored()) giveUp();
  };
  window.addEventListener(ADS_OFF_EVENT, onAdsOff);
  const check = () => {
    const s = ins.getAttribute('data-ad-status');
    if (s === 'unfilled') giveUp();
    else if (s === 'filled') window.clearTimeout(timer);
  };
  const status = new MutationObserver(check);
  status.observe(ins, { attributes: true, attributeFilter: ['data-ad-status'] });
  timer = window.setTimeout(() => {
    if (ins.getAttribute('data-ad-status') !== 'filled') giveUp();
  }, GIVE_UP_MS);

  const script = document.createElement('script');
  script.async = true;
  script.crossOrigin = 'anonymous';
  script.src = `https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${encodeURIComponent(ADSENSE_CLIENT)}`;
  script.onerror = giveUp;
  document.head.append(script);
  try {
    (window.adsbygoogle = window.adsbygoogle || []).push({});
  } catch (error) {
    console.error('[ads]', error);
    giveUp();
  }
}
