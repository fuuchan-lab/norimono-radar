// Google アカウントでのログインと、利用者の登録内容（トラッキング中の列車・飛行機・船、お気に入りの駅）の保存。
// ログインは Google Identity Services のトークン方式で、ブラウザだけで完結する（LeadLog と同じ）。
// 保存先は利用者の Google ドライブのアプリ専用領域（appDataFolder）の user.json。
// 利用者のドライブの一覧には出ず、このアプリからしか読み書きできない

import { checkAdsAllowlist } from './ads';

/** OAuth クライアント ID（公開してよい値）。未設定ならログイン機能を出さない */
export const GOOGLE_CLIENT_ID: string = import.meta.env.VITE_GOOGLE_CLIENT_ID ?? '';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const SCOPES = `${DRIVE_SCOPE} https://www.googleapis.com/auth/userinfo.profile`;
const DATA_FILE = 'user.json';

export type FavKind = 'train' | 'aircraft' | 'ship' | 'station';
/** id: 列車名＋号数 / 便名やコールサイン / MMSI / 駅名。label は一覧に出す名前 */
export interface Fav { id: string; label: string }
/** 設定（ログイン中は、変えたものがほかの端末でも既定になる）。未設定の項目は端末の設定のまま */
export interface Settings {
  lang?: 'ja' | 'en';
  theme?: 'auto' | 'light' | 'dark';
  domestic?: boolean;
  international?: boolean;
  ships?: boolean;
  cargo?: boolean;
  rain?: boolean;
}
export interface UserData { version: 1; favorites: Record<FavKind, Fav[]>; settings: Settings }
/** id: Google アカウントの番号。取り直すときに Google に伝えると、アカウントを選ぶ画面を飛ばせる（以前のログインでは未保存） */
export interface Account { name: string; picture: string; id?: string }
/** 待っている処理の種類（砂時計と一緒に出す文言を決める）。signin: ログイン中、load: ドライブから読み込み中、save: ドライブに保存中 */
export type DriveTask = 'signin' | 'load' | 'save';

const emptyData = (): UserData => ({ version: 1, favorites: { train: [], aircraft: [], ship: [], station: [] }, settings: {} });

/**
 * 保存した内容を今の形にそろえる。以前登録できた API キー（aisstream.io・AeroDataBox）は使わなくなったので読み込まない
 * （次の保存でドライブからも消える）
 */
function clean(d: Partial<UserData> & { keys?: unknown }): UserData {
  const { keys: _old, ...rest } = d;
  return { ...emptyData(), ...rest, favorites: { ...emptyData().favorites, ...rest.favorites }, settings: { ...rest.settings } };
}

// base: まだドライブに保存できていない変更があるときだけ置く、変更する前の内容
const KEY = { token: 'auth.token', account: 'auth.account', data: 'user.data', base: 'user.base' };
function load<T>(key: string): T | null {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : null;
  } catch {
    return null;
  }
}
function store(key: string, value: unknown) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 保存できなくても、ドライブには保存される
  }
}

/** ドライブの内容に、この端末で変えたところ（base から mine への差）だけを重ねる。ほかの端末で変えた分は残る */
function mergeData(base: UserData, mine: UserData, remote: UserData): UserData {
  const favorites = { ...remote.favorites };
  for (const kind of Object.keys(emptyData().favorites) as FavKind[]) {
    const before = new Set(base.favorites[kind].map((f) => f.id));
    const now = new Set(mine.favorites[kind].map((f) => f.id));
    const kept = remote.favorites[kind].filter((f) => !before.has(f.id) || now.has(f.id));
    const has = new Set(kept.map((f) => f.id));
    favorites[kind] = [...kept, ...mine.favorites[kind].filter((f) => !before.has(f.id) && !has.has(f.id))];
  }
  const changed = Object.entries(mine.settings).filter(([k, v]) => v !== base.settings[k as keyof Settings]);
  return { ...remote, favorites, settings: { ...remote.settings, ...Object.fromEntries(changed) } };
}

let token = load<{ value: string; expires: number }>(KEY.token);
const cachedAccount = load<Account>(KEY.account);
const cachedData = cachedAccount && load<UserData>(KEY.data);

/** 画面に出す状態。account が null ならゲスト（閲覧のみ） */
export const user = {
  account: cachedAccount,
  data: clean(cachedData || {}),
  busy: false,
  /** busy のときに何を待っているか */
  task: null as DriveTask | null,
  error: '',
};

const listeners = new Set<() => void>();
export const onUserChange = (f: () => void) => listeners.add(f);
const emit = () => listeners.forEach((f) => f());

// ---- Google Identity Services ----
interface TokenResponse { access_token?: string; expires_in?: string | number; error?: string; error_description?: string }
interface Oauth2 {
  initTokenClient(config: {
    client_id: string;
    scope: string;
    callback: (res: TokenResponse) => void;
    error_callback?: (err: { type: string }) => void;
  }): { requestAccessToken(options?: { prompt?: string; login_hint?: string }): void };
  hasGrantedAllScopes(res: TokenResponse, ...scopes: string[]): boolean;
  revoke(token: string, done?: () => void): void;
}
declare global {
  interface Window { google?: { accounts?: { oauth2?: Oauth2 } } }
}

let gis: Promise<void> | null = null;
/** ログインのポップアップはタップの直後に開く必要があるので、ログインしそうなときに先に読み込んでおく */
export function preloadGoogle(): Promise<void> {
  gis ??= new Promise<void>((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => {
      gis = null;
      reject(new Error('Google のログイン機能を読み込めませんでした'));
    };
    document.head.appendChild(s);
  });
  return gis;
}

/** ドライブへの保存のチェックを外された後は、次のログインで確認画面を必ず出す（チェックを入れ直せるように） */
let forceConsent = false;

/** ポップアップでアクセストークンを取る。タップの処理の中で、await より前に呼ぶ */
function requestToken(prompt: '' | 'consent' | 'select_account'): Promise<string> {
  return new Promise((resolve, reject) => {
    const g = window.google?.accounts?.oauth2;
    if (!g) {
      preloadGoogle().catch(() => {});
      reject(new Error('ログインの準備中です。もう一度押してください'));
      return;
    }
    // アカウントを選び直すときは、前回のアカウントを伝えない
    const hint = prompt === 'select_account' ? undefined : user.account?.id;
    let settled = false;
    const done = (f: () => void) => {
      if (settled) return;
      settled = true;
      f();
    };
    g.initTokenClient({
      client_id: GOOGLE_CLIENT_ID,
      scope: SCOPES,
      callback: (res) => done(() => {
        if (res.error || !res.access_token) return reject(new Error(res.error_description || 'ログインできませんでした'));
        if (!g.hasGrantedAllScopes(res, DRIVE_SCOPE)) {
          forceConsent = true;
          return reject(new Error('Google ドライブへの保存が許可されていません。ログインし直して、ドライブのチェックを入れてください'));
        }
        forceConsent = false;
        token = { value: res.access_token, expires: Date.now() + (Number(res.expires_in ?? 3600) - 60) * 1000 };
        store(KEY.token, token);
        resolve(token.value);
      }),
      error_callback: (err) => {
        // ポップアップを閉じた通知がトークンより先に届くことがあるので少し待つ
        const delay = err.type === 'popup_closed' ? 8000 : 0;
        setTimeout(() => done(() => reject(new Error(err.type === 'popup_failed_to_open'
          ? 'ログイン画面を開けませんでした。ポップアップを許可してください'
          : 'ログインが中断されました'))), delay);
      },
    }).requestAccessToken(hint ? { prompt, login_hint: hint } : { prompt });
  });
}

const tokenValid = () => !!token && token.expires > Date.now();
/** 取り直しの途中なら、それを待つ（1回のタップでポップアップを2つ開かないように） */
let pendingToken: Promise<string> | null = null;
function silentToken(): Promise<string> {
  pendingToken ??= requestToken('').finally(() => {
    pendingToken = null;
  });
  return pendingToken;
}
const validToken = () => (tokenValid() ? Promise.resolve(token!.value) : silentToken());

async function api(url: string, init: RequestInit = {}, retry = true): Promise<Response> {
  const t = await validToken();
  const res = await fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${t}` } });
  if (res.status === 401 && retry) {
    token = null;
    return api(url, init, false);
  }
  if (!res.ok) throw new Error(`Google ドライブ ${res.status}`);
  return res;
}

// ---- ドライブの user.json ----
let fileId: string | null = null;

async function readRemote(): Promise<UserData | null> {
  if (!fileId) {
    const q = encodeURIComponent(`name='${DATA_FILE}'`);
    const list = (await (await api(`https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id)`)).json()) as { files: { id: string }[] };
    fileId = list.files[0]?.id ?? null;
    if (!fileId) return null;
  }
  try {
    return clean((await (await api(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`)).json()) as Partial<UserData>);
  } catch (err) {
    fileId = null; // 消されていたら、次は探し直す
    throw err;
  }
}

async function writeRemote(d: UserData) {
  const body = JSON.stringify(d);
  if (fileId) {
    await api(`https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=media`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body,
    });
    return;
  }
  const b = `sl${Math.random().toString(36).slice(2)}`;
  const meta = JSON.stringify({ name: DATA_FILE, parents: ['appDataFolder'] });
  const res = await api('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', {
    method: 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${b}` },
    body: `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${b}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${b}--`,
  });
  fileId = ((await res.json()) as { id: string }).id;
}

function setData(d: UserData) {
  user.data = d;
  store(KEY.data, d);
}

/**
 * まだドライブに保存できていない変更があるとき、変更する前の内容（なければ null）。
 * 端末にも置き、オフラインやログイン切れで保存できないまま閉じても、次に開いたときに保存し直す
 */
const cachedBase = cachedData && load<UserData>(KEY.base);
let base: UserData | null = cachedBase ? clean(cachedBase) : null;
function setBase(d: UserData | null) {
  base = d;
  store(KEY.base, d);
}

/** ログイン・ログアウトのたびに増やす。前のアカウントの処理の続きを捨てるために使う */
let session = 0;
let signingIn = false;

/** ドライブの内容を取り込み、この端末で変えたところがあれば重ねて保存する */
async function sync() {
  const mySession = session;
  const remote = await readRemote();
  if (mySession !== session) return;
  if (remote) {
    setData(base ? mergeData(base, user.data, remote) : remote);
    if (base) setBase(remote);
  }
  if (!base) return;
  const sent = user.data;
  await writeRemote(sent);
  if (mySession !== session) return;
  // 保存の間にまた変えていたら、その分は次の保存で送る
  setBase(user.data === sent ? null : sent);
}

let queue: Promise<void> = Promise.resolve();
/** 読み込み・保存を1つずつ順に行う（同時に行うと、古い内容で上書きし合うため） */
function enqueue(kind: 'load' | 'save', ready: Promise<unknown> = Promise.resolve()) {
  ready.catch(() => {}); // 失敗は下の run で表示する
  const mySession = session;
  const stale = () => mySession !== session || signingIn;
  queue = queue.then(async () => {
    if (stale() || (kind === 'save' && !base)) return; // 保存するものは、前の処理で保存済み
    await run(kind, async () => {
      await ready;
      if (stale()) return;
      // 番号を保存していなかった頃のログインなら、ここで保存する（失敗しても、登録内容の取り込みは続ける）
      if (user.account && !user.account.id) await loadAccount().catch(() => {});
      if (!stale()) await sync();
    });
  });
}

/** アカウントの名前・画像・番号を読み込んで、この端末に保存する */
async function loadAccount() {
  const info = (await (await api('https://www.googleapis.com/oauth2/v2/userinfo')).json()) as { id?: string; name?: string; picture?: string };
  if (!token) return; // 読み込みの間にログアウトしていたら、戻さない
  user.account = { name: info.name ?? 'Google アカウント', picture: info.picture ?? '', id: info.id };
  store(KEY.account, user.account);
}

/** 処理中の表示とエラーをまとめて扱う */
async function run(kind: DriveTask, task: () => Promise<void>) {
  user.busy = true;
  user.task = kind;
  user.error = '';
  emit();
  try {
    await task();
  } catch (err) {
    user.error = err instanceof Error ? err.message : String(err);
  } finally {
    // 成功しても失敗しても砂時計を消す
    user.busy = false;
    user.task = null;
    emit();
  }
}

// ---- 公開する操作 ----

/** ログイン（タップの処理から呼ぶ） */
export function signIn(switchAccount = false) {
  // 確認画面は、まだ許可していない時だけ Google が出す（''）。毎回 consent にすると、許可済みでも
  // ログインのたびに確認画面を通ることになるため（ドライブのチェックを外された後だけ consent）
  const tokenPromise = requestToken(switchAccount ? 'select_account' : forceConsent ? 'consent' : '');
  return run('signin', async () => {
    await tokenPromise;
    const mySession = (session += 1);
    signingIn = true;
    try {
      // ログインできたら、ドライブからの読み込みを待っている表示に変える
      user.task = 'load';
      emit();
      fileId = null;
      const before = user.account?.id;
      try {
        await loadAccount();
      } catch (err) {
        // どのアカウントのトークンか分からないまま、前のアカウントの内容を保存しない
        token = null;
        store(KEY.token, null);
        throw err;
      }
      if (mySession !== session) return; // 読み込みの間にログアウトした
      void checkAdsAllowlist((url) => api(url)); // 広告を出さない人なら、広告を消す
      // 別のアカウントなら、前のアカウントの内容を持ち込まない
      if (!before || before !== user.account?.id) {
        setBase(null);
        setData(emptyData());
      }
      await sync();
    } finally {
      if (mySession === session) signingIn = false;
    }
    if (base) enqueue('save');
  });
}

export function signOut() {
  if (token) window.google?.accounts?.oauth2?.revoke(token.value);
  session += 1;
  signingIn = false;
  base = null;
  token = null;
  fileId = null;
  user.account = null;
  user.error = '';
  user.data = emptyData();
  for (const k of Object.values(KEY)) store(k, null);
  emit();
}

/**
 * 起動時・画面に戻ったとき: 他の端末で変えた内容を取り込む。
 * トークンが切れていれば、ポップアップを開けない（ブラウザが操作なしのポップアップを止める）ので、手元の内容のまま表示し、
 * 次に画面をタップした時に取り直して取り込む（ログアウトはしない）
 */
export function refresh() {
  if (!user.account || !GOOGLE_CLIENT_ID || signingIn || !navigator.onLine) return;
  preloadGoogle().catch(() => {});
  if (!tokenValid()) {
    reloadOnNextTap();
    return;
  }
  enqueue('load');
}

/**
 * 次に画面のどこかをタップした時に、トークンを取り直してドライブの内容を取り込む。ポップアップはタップの直後にしか開けないので、
 * click（タッチでも操作として扱われる）の中で、await を挟まずに呼ぶ。許可済みなら Google の画面は開いてすぐ閉じる
 */
let reloadArmed = false;
function reloadOnNextTap() {
  if (reloadArmed) return;
  reloadArmed = true;
  const onClick = () => {
    document.removeEventListener('click', onClick, true);
    reloadArmed = false;
    if (!user.account || tokenValid()) return;
    enqueue('load', silentToken());
  };
  document.addEventListener('click', onClick, true);
}

export const isFav = (kind: FavKind, id: string) => user.data.favorites[kind].some((f) => f.id === id);

/** この端末で変えた内容を残して、ドライブに保存する */
function edit(d: UserData) {
  if (!base) setBase(user.data);
  setData(d);
  emit();
  // トークンが切れていたらここでポップアップを開く（タップの直後でないと開けない）
  enqueue('save', validToken());
}

/** 登録・解除してドライブに保存する（タップの処理から呼ぶ）。ゲストなら false */
export function toggleFav(kind: FavKind, fav: Fav): boolean {
  if (!user.account) return false;
  const list = user.data.favorites[kind];
  const next = isFav(kind, fav.id) ? list.filter((f) => f.id !== fav.id) : [...list, fav];
  edit({ ...user.data, favorites: { ...user.data.favorites, [kind]: next } });
  return true;
}

/** 設定を変えたとき（タップの処理から呼ぶ）。ログイン中だけ Google ドライブに保存する。ゲストなら何もしない */
export function saveSettings(patch: Settings): boolean {
  if (!user.account) return false;
  edit({ ...user.data, settings: { ...user.data.settings, ...patch } });
  return true;
}

