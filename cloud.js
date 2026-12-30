/* Cloud storage for the striped planner. Supabase client-side publishable key + RLS. */
(() => {
  'use strict';

  const URL = String(window.PLANNER_SUPABASE_URL || '').trim();
  const KEY = String(window.PLANNER_SUPABASE_PUBLISHABLE_KEY || '').trim();
  const EMAIL_STORE = "striped-planner-login-email-v1";
  let savedEmail = "";
  try { savedEmail = localStorage.getItem(EMAIL_STORE) || ""; } catch {}
  const $id = id => document.getElementById(id);
  const validConfig = /^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/i.test(URL)
    && KEY.startsWith('sb_publishable_')
    && KEY.length > 25;

  if (!validConfig) {
    $id('phraseMessage').textContent = 'Для входа сначала заполни config.js и подключи Supabase.';
    $id('phraseSubmit').disabled = true;
    return;
  }
  if (!window.supabase?.createClient) {
    $id('phraseMessage').textContent = 'Сервис входа временно недоступен. Проверь интернет.';
    $id('phraseSubmit').disabled = true;
    return;
  }

  const db = window.supabase.createClient(URL, KEY, {
    auth: { persistSession: false, autoRefreshToken: true, detectSessionInUrl: false }
  });
  let userId = null;
  let ready = false;
  let generation = 0;
  let pending = {};
  let writing = false;
  let refreshing = false;
  let saveTimer;
  let statusError = false;
  const validDay = day => /^\d{4}-\d{2}-\d{2}$/.test(day);
  const cacheKey = id => `polina-striped-planner-cloud-cache-v1:${id}`;
  const migratedKey = id => `polina-striped-planner-cloud-imported-v1:${id}`;

  function setStatus(message, bad=false) {
    $id('saveState').textContent = message;
    $id('saveState').classList.toggle('error', bad);
    statusError = bad;
  }
  function cloudModeActive(){ return !!userId && ready; }
  function sanitizedDayTexts(obj){
    const result = {};
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return result;
    for (const [date, text] of Object.entries(obj)) {
      if (validDay(date) && typeof text === 'string') result[date] = text;
    }
    return result;
  }
  function readCache(id){
    try {
      const saved = JSON.parse(localStorage.getItem(cacheKey(id)) || '{}');
      return {dayTexts:sanitizedDayTexts(saved.dayTexts), pending: saved.pending || {}};
    } catch { return {dayTexts:{},pending:{}}; }
  }
  function persistCache(){
    if (!userId) return;
    try {
      localStorage.setItem(cacheKey(userId), JSON.stringify({dayTexts:content.dayTexts, pending}));
    } catch { setStatus('⚠ Нет места для локальной копии', true); }
  }
  function syncEmailField(){
    const stored = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(savedEmail);
    $id('emailSetup').hidden = stored;
    $id('changeEmailBtn').hidden = !stored;
    $id('emailInput').required = !stored;
    if(stored) $id('emailInput').value = '';
  }
  $id('changeEmailBtn').addEventListener('click',()=>{
    savedEmail = '';
    try { localStorage.removeItem(EMAIL_STORE); } catch {}
    syncEmailField();
    $id('emailInput').focus();
  });
  function showSignedOut(){
    syncEmailField();
    $id('plannerApp').hidden = true;
    $id('lockScreen').hidden = false;
    $id('phraseMessage').textContent = '';
    $id('phraseInput').value = '';
    setStatus('○ Ожидание входа');
  }
  function showSignedIn(){
    $id('plannerApp').hidden = false;
    $id('lockScreen').hidden = true;
    setStatus('✓ Сохранено в облаке');
  }

  async function getAllRemote(id){
    const output = {};
    let offset = 0;
    while (true) {
      const {data, error} = await db.from('planner_days')
        .select('day,content')
        .eq('user_id', id)
        .order('day', {ascending:true})
        .range(offset, offset + 999);
      if (error) throw error;
      for (const row of data || []) if(validDay(row.day) && typeof row.content === 'string') output[row.day] = row.content;
      if (!data || data.length < 1000) break;
      offset += 1000;
    }
    return output;
  }

  function applyRemote(remote, cache){
    pending = {};
    for (const date of Object.keys(cache.pending || {})) if(validDay(date)) pending[date] = true;
    const dayTexts = {...remote};
    for (const date of Object.keys(pending)) dayTexts[date] = cache.dayTexts[date] || '';
    content = {version:3,dayTexts};
    persistCache();
    renderWeek(); renderMonth();
  }

  function scheduleWrite(delay=750){
    if(!cloudModeActive()) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushPending,delay);
  }

  async function flushPending(){
    if(!cloudModeActive() || writing || !Object.keys(pending).length) return;
    const currentId = userId;
    const currentGeneration = generation;
    writing = true;
    const snapshot = Object.keys(pending).filter(validDay).map(day => ({
      user_id:currentId, day,
      content:String(content.dayTexts[day] || '').slice(0,30000),
      updated_at: new Date().toISOString()
    }));
    setStatus('⟳ Сохраняю в облаке…');
    try {
      // 100 rows per request to avoid oversized payloads.
      for(let offset=0; offset<snapshot.length;offset+=100){
        const chunk = snapshot.slice(offset,offset+100);
        const {error} = await db.from('planner_days').upsert(chunk,{onConflict:'user_id,day'});
        if(error) throw error;
        if(currentGeneration!==generation || currentId!==userId) return;
        for (const row of chunk) {
          if (Object.hasOwn(pending,row.day) && (content.dayTexts[row.day] || '') === row.content) delete pending[row.day];
        }
        persistCache();
      }
      if(currentGeneration===generation && currentId===userId) setStatus(Object.keys(pending).length ? '⟳ Есть новые изменения…' : '✓ Сохранено в облаке');
    } catch (error) {
      if(currentGeneration===generation && currentId===userId) {
        console.warn('Cloud save error:',error);
        setStatus('⚠ Нет связи с облаком — изменения на этом устройстве',true);
      }
    } finally {
      writing=false;
      if(cloudModeActive() && Object.keys(pending).length) scheduleWrite(statusError ? 9000 : 800);
    }
  }

  async function refresh(){
    if(!cloudModeActive() || refreshing || writing) return;
    if (document.activeElement?.classList.contains('day-text')) return; // do not interrupt typing
    refreshing=true;
    const currentId=userId, currentGeneration=generation;
    try {
      const remote = await getAllRemote(currentId);
      if(currentId!==userId || currentGeneration!==generation) return;
      const merged = {...remote};
      for(const date of Object.keys(pending)) merged[date] = content.dayTexts[date] || '';
      if(JSON.stringify(merged)!==JSON.stringify(content.dayTexts)) {
        content={version:3,dayTexts:merged};
        persistCache(); renderWeek(); renderMonth();
      }
      if(!Object.keys(pending).length) setStatus('✓ Сохранено в облаке');
    } catch (error) {
      console.warn('Cloud refresh error:',error);
      setStatus('⚠ Облако временно недоступно — есть локальная копия',true);
    } finally {refreshing=false;}
  }

  async function loadFor(id){
    const currentGeneration=++generation;
    userId=id;
    ready=false;
    clearTimeout(saveTimer);
    setStatus('⟳ Загружаю записи из облака…');
    $id('phraseMessage').textContent = 'Загружаю записи…';
    const cache = readCache(id);
    let remote;
    try {
      remote=await getAllRemote(id);
    } catch(error) {
      if(generation!==currentGeneration) return;
      console.warn('Cloud initial load error:',error);
      pending = Object.fromEntries(Object.keys(cache.pending).filter(validDay).map(day=>[day,true]));
      content={version:3,dayTexts:cache.dayTexts};
      ready=true;
      renderWeek();renderMonth();showSignedIn();
      setStatus('⚠ Нет связи — показываю локальную копию',true);
      scheduleWrite(9000);
      return;
    }
    if(generation!==currentGeneration) return;
    applyRemote(remote,cache);
    ready=true;
    showSignedIn();

    // Transfer existing local-only data once, preserving any already synced days.
    if(!localStorage.getItem(migratedKey(id))){
      const legacy = loadContent();
      const candidates = Object.entries(legacy.dayTexts || {}).filter(([day,text]) => validDay(day) && typeof text === 'string' && text.trim() && !Object.hasOwn(remote,day));
      if(candidates.length){
        const yes = confirm(`В этом браузере есть ${candidates.length} записей из старого планера. Перенести их в облако? Уже существующие облачные записи останутся без изменений.`);
        if(generation!==currentGeneration) return;
        if(yes){
          for(const [day,text] of candidates){content.dayTexts[day]=text;pending[day]=true;}
          persistCache();renderWeek();renderMonth();
          toast('Старые записи добавлены в облачную очередь');
        }
      }
      try{localStorage.setItem(migratedKey(id),'1');}catch{}
    }
    setStatus(Object.keys(pending).length ? '⟳ Есть изменения для синхронизации…' : '✓ Сохранено в облаке');
    if(Object.keys(pending).length) scheduleWrite(100);
  }

  function handleSession(session){
    const id = session?.user?.id || null;
    if(id===userId) return;
    if(!id){
      generation++;
      clearTimeout(saveTimer);
      userId=null;ready=false;pending={};
      content=loadContent();
      renderWeek();renderMonth();showSignedOut();
    } else loadFor(id);
  }

  window.plannerCloud = {
    isReady: cloudModeActive,
    localChange(day){
      if(!cloudModeActive()) return;
      if(day && validDay(day)) pending[day]=true;
      else for(const key of Object.keys(content.dayTexts)) if(validDay(key))pending[key]=true;
      persistCache();
      setStatus('⟳ Жду сохранения в облако…');
      scheduleWrite();
    },
    importDates(dates){
      for(const day of dates) if(validDay(day)) pending[day]=true;
      persistCache();setStatus('⟳ Импорт сохраняется в облако…');scheduleWrite(100);
    }
  };

  async function signInWithPhrase(event){
    event.preventDefault();
    const phrase = $id('phraseInput').value;
    const email = (savedEmail || $id('emailInput').value).trim().toLowerCase();
    if (!phrase || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return;
    const message = $id('phraseMessage');
    message.textContent = 'Проверяю…';
    $id('phraseSubmit').disabled = true;
    try {
      // The phrase is never stored in public code or localStorage.
      const {data,error} = await db.auth.signInWithPassword({
        email, password: phrase
      });
      if(error) throw error;
      savedEmail = email;
      try { localStorage.setItem(EMAIL_STORE, savedEmail); } catch {}
      $id('phraseInput').value = '';
      message.textContent = 'Загружаю календарь…';
      handleSession(data.session);
    } catch (error) {
      console.warn('Planner sign-in failure:', error);
      message.textContent = 'Не получилось войти. Проверь фразу и настройки.';
    } finally {
      $id('phraseSubmit').disabled = false;
    }
  }
  $id('phraseForm').addEventListener('submit', signInWithPhrase);

  $id('cloudLogout').addEventListener('click',async()=>{
    const {error}=await db.auth.signOut();
    if(error)alert('Не удалось выйти: '+error.message);
  });

  showSignedOut();
  db.auth.onAuthStateChange((_event, session)=>{
    // Do not await Supabase calls from inside the auth-state callback.
    setTimeout(()=>handleSession(session),0);
  });
  db.auth.getSession().then(({data,error})=>{
    if(error) console.warn('Session error:',error);
    handleSession(data?.session || null);
  }).catch(console.warn);

  setInterval(()=>{if(document.visibilityState==='visible')refresh();},45000);
  document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible'){flushPending();refresh();}});
  window.addEventListener('focus',()=>{flushPending();refresh();});
  document.addEventListener('focusout', event => {
    if(event.target?.classList?.contains('day-text')) setTimeout(()=>{flushPending();refresh();},350);
  });
})();
