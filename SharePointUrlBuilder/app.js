'use strict';
/**
 * SharePoint URLビルダーの初期化。
 * config.js → 本ファイルの順にdeferで読み込む。
 * 即時実行関数内に変数を閉じ込め、グローバル名前空間の衝突を防ぐ。
 * @returns {void}
 */
(() => {

  // 保存スキーマのバージョンを含むlocalStorageのキー。
  const KEY = 'sharepoint-url-builder.v1';

  // 保存件数の上限。超過した古い履歴はrecord()で切り捨てる。
  const MAX_HISTORY = 200;

  // history_idごとの直接入力候補は、最近使用した50件まで保持する。
  const MAX_INPUT_HISTORY = 50;
  const MATCH_LABELS = { Eq: '一致', Contains: '含む', BeginsWith: '始まる' };

  // 履歴の削除演出時間（ミリ秒）と、二重削除・途中再描画を防ぐ処理中フラグ。
  const HISTORY_DELETE_DURATION = 500;
  let historyDeleting = false;

  // 開いている入力候補の終了処理。列再描画時にも後始末する。
  let closeInputSuggestions = null;

  /**
   * IDから画面要素を取得する。
   *
   * @param {string} id - index.htmlで定義した要素ID。
   * @returns {HTMLElement|null} 対象要素。
   */
  const $ = id => document.getElementById(id);

  // config.jsから受け取る共通設定。実行中は変更しない。
  const config = window.SP_URL_CONFIG;

  /**
   * 保存対象のJSON互換データを複製し、履歴と現在値の参照を分離する。
   *
   * @param {*} value - JSONとして保存できる値。
   * @returns {*} 深いコピー。
   */
  const clone = value => JSON.parse(JSON.stringify(value));

  /**
   * 操作結果を画面の通知領域に表示する。
   *
   * @param {string} message - 表示するメッセージ。
   * @returns {void}
   */
  const notify = message => {
    $('message').textContent = message;
  };

  /**
   * 検証を中断し、呼び出し側のcatchへエラーを渡す。
   *
   * @param {string} message - エラーの説明。
   * @throws {Error} 常に例外を送出する。
   * @returns {never}
   */
  function fail(message) {
    throw new Error(message);
  }

  /**
   * 配列以外のオブジェクトかを判定する。
   *
   * @param {*} value - 判定対象。
   * @returns {*} オブジェクトならtrue。偽の場合はfalseまたは元のfalsy値。
   */
  const isObject = value => value && typeof value === 'object' && !Array.isArray(value);

  /**
   * 外部入力の文字列・長さ・制御文字を検証する。
   *
   * @param {*} value - 検証対象。
   * @param {number} [max=2000] - 文字列長の上限（UTF-16単位）。
   * @returns {string} 検証済みの文字列。
   * @throws {Error} 形式が不正な場合。
   */
  function text(value, max = 2000) {
    if (typeof value !== 'string' || value.length > max || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value)) {
      fail('文字列の形式または長さが不正です。');
    }
    return value;
  }

  /**
   * 相対パスを検証し、階層区切りを保って各セグメントをエンコードする。
   *
   * @param {string} value - 未エンコードの相対パス。
   * @returns {string} URL用の相対パス。
   * @throws {Error} 空の階層、親階層参照、予約文字などを含む場合。
   */
  function path(value) {
    text(value);
    if (!value || /[?#%\\]/.test(value) || value.split('/').some(p => !p || p === '.' || p ===
        '..')) {
      fail('設定のパスは未エンコードの相対パスにしてください。');
    }
    return value.split('/').map(encodeURIComponent).join('/');
  }

  /**
   * filenameをページ・固定クエリ・フラグメントへ分解する。
   * エンコード済みの%xxを維持し、日本語・空白などだけをURL向けに変換する。
   * @param {string} value - オプション付きの相対ページ指定。
   * @returns {Object} pathname、query、fragment。
   */
  function parseViewFilename(value) {
    text(value, 16000);
    const hashAt = value.indexOf('#');
    const beforeHash = hashAt < 0 ? value : value.slice(0, hashAt);
    const fragment = hashAt < 0 ? '' : value.slice(hashAt);
    const queryAt = beforeHash.indexOf('?');
    const pathname = queryAt < 0 ? beforeHash : beforeHash.slice(0, queryAt);
    const query = queryAt < 0 ? '' : beforeHash.slice(queryAt + 1);

    // リスト配下の相対指定は維持する。クエリ内のURLや予約文字には制限をかけない。
    if (!pathname || /^[a-z][a-z0-9+.-]*:/i.test(pathname) ||
        pathname.startsWith('/') || pathname.includes('\\')) {
      fail('filenameにはリスト配下の相対ページ名を指定してください。');
    }
    const encodedPath = pathname.split('/').map(segment => {
      let decoded = segment;
      try { decoded = decodeURIComponent(segment); } catch (_) { /* 裸の%は後で符号化する。 */ }
      if (!segment || decoded === '.' || decoded === '..' || /[/\\]/.test(decoded)) {
        fail('filenameのパスに空の階層や親階層参照は指定できません。');
      }
      return encodeURIComponent(segment).replace(/%25([0-9a-f]{2})/gi, '%$1');
    }).join('/');
    const encodeOptions = part => encodeURI(part).replace(/%25([0-9a-f]{2})/gi, '%$1');
    return { pathname: encodedPath, query: encodeOptions(query), fragment: encodeOptions(fragment) };
  }

  /**
   * 固定クエリへ画面の条件を追加する。同名パラメータは画面側を優先する。
   * @param {string} query - filenameで指定されたエンコード済みクエリ。
   * @param {Array<string>} pairs - 画面から生成したキー=値。
   * @returns {string} 結合したクエリ（先頭の?は含めない）。
   */
  function mergeViewQuery(query, pairs) {
    if (!pairs.length) return query;
    const names = new Set(pairs.map(pair => pair.split('=')[0].toLowerCase()));
    const fixed = query.split('&').filter(part => {
      if (!part) return false;
      let key = part.split('=')[0];
      try { key = decodeURIComponent(key.replace(/\+/g, ' ')); } catch (_) { /* 元のキーで比較する。 */ }
      return !names.has(key.toLowerCase());
    });
    return [...fixed, ...pairs].join('&');
  }

  /**
   * 必須のビュー配列とviewIdを検証し、表示ページを取得する。
   * @param {Object} list - listTypesの設定要素。
   * @returns {Array<Object>} ビューID・表示名・未エンコードのfilenameの一覧。
   */
  function getViews(list) {
    const value = list.viewPage;
    if (!Array.isArray(value) || !value.length) {
      fail('各リストのviewPageに1件以上のビューを定義してください。');
    }
    const ids = new Set();
    const departments = new Set(config.departments.map(d => d.id));
    const views = value.map(view => {
      if (!isObject(view)) fail('viewPageの要素はビュー設定の辞書にしてください。');
      text(view.name);
      if (!view.name) fail('ビュー名を指定してください。');
      // 波括弧付きGUIDも受け付け、URLには波括弧を付けずに出力する。
      text(view.viewId);
      const viewId = view.viewId.replace(/^\{([0-9a-f-]+)\}$/i, '$1').toLowerCase();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(viewId)) {
        fail('ビュー「' + view.name + '」のviewIdにGUIDを指定してください。');
      }
      if (ids.has(viewId)) fail('同一リスト内のviewIdが重複しています。所属部門はdepartmentIdsにまとめてください。');
      ids.add(viewId);
      // 1部門の文字列指定も受け付ける。空文字はTOP、空配列は非表示。
      const departmentIds = typeof view.departmentIds === 'string'
        ? [view.departmentIds] : view.departmentIds;
      if (!Array.isArray(departmentIds) || new Set(departmentIds).size !== departmentIds.length ||
          departmentIds.some(id => !departments.has(id))) {
        fail('ビュー「' + view.name + '」のdepartmentIdsを確認してください。');
      }
      // 配列の並べ替えで保存済みの選択が変わらないよう、GUIDを保存キーにする。
      return { key: viewId, name: view.name, filename: view.filename, viewId, departmentIds };
    });
    for (const view of views) {
      parseViewFilename(view.filename);
    }
    return views;
  }

  /** 保存されたビューIDを解決する。旧データ・削除済みIDは先頭ビューへ移行する。 */
  function getView(list, key, department) {
    const views = getViews(list).filter(view => view.departmentIds.includes(department));
    if (!views.length) fail('この部門で利用できるビューがありません。');
    return views.find(view => view.key === key) ?? views[0];
  }

  function getViewPage(list, key, department) {
    return getView(list, key, department).filename;
  }

  /** リストとビューの組ごとに選択ボタンを用意する。 */
  function listOptions(department) {
    return getLists(department).flatMap(list => getViews(list).filter(view => view.departmentIds.includes(department)).map(view => ({
      id: JSON.stringify([list.id, view.key]),
      listId: list.id,
      viewKey: view.key,
      name: list.name,
      viewName: view.name
    })));
  }

  /**
   * 選択部門を取得する。旧保存状態では従来の単一departmentを利用する。
   * @param {Object} state - 選択状態。
   * @returns {Array<string>} 選択順の部門ID。
   */
  function selectedDepartments(state) {
    return state.departments ?? [state.department];
  }

  /**
   * 全選択部門で利用できるリスト・ビューを返す。
   * 部門別GUIDは異なっても、同一リスト内の名前・filenameが一致すれば同じビューとして扱う。
   * @param {Object} state - 選択状態。
   * @returns {Array<Object>} 代表部門の選択肢。
   */
  function commonListOptions(state) {
    const departments = selectedDepartments(state);
    return listOptions(departments[0]).filter(option => {
      const list = config.listTypes.find(item => item.id === option.listId);
      const view = getViews(list).find(item => item.key === option.viewKey);
      return departments.every(department => getViews(list).some(candidate =>
        candidate.departmentIds.includes(department) &&
        candidate.name === view.name && candidate.filename === view.filename));
    });
  }

  /**
   * 起点部門から操作した部門までを、画面の表示順で範囲選択する。
   * 先頭の選択部門を起点として維持するため、連続したShiftクリックでも起点は変わらない。
   * @param {Object} state - 更新する選択状態。
   * @param {string} id - 範囲の終点となる部門ID（TOPの空文字も有効）。
   * @returns {void}
   */
  function selectDepartmentRange(state, id) {
    const anchor = selectedDepartments(state)[0];
    const departmentIds = config.departments.map(department => department.id);
    const start = departmentIds.indexOf(anchor);
    const end = departmentIds.indexOf(id);

    // 不正なIDが渡された場合は現在の選択を維持する。
    if (start < 0 || end < 0) return;

    // 両端を含む範囲へ置き換える。起点を先頭に残し、保存・復元後も起点を維持する。
    const range = departmentIds.slice(Math.min(start, end), Math.max(start, end) + 1);
    state.departments = [anchor, ...range.filter(department => department !== anchor)];
  }

  /**
   * 対象リストで許可された直接入力だけを半角セミコロンで分割する。
   * @param {Object} state - 元の選択状態。入力履歴・条件復元用に変更しない。
   * @param {Object} list - 選択中のリスト設定。
   * @returns {Array<Object>} 値ごとのフィルタ。分割不要なら元の条件を1件返す。
   */
  function expandFilterValues(state, list) {
    const key = list.allowMultiValueFilterKey;
    const input = key === undefined ? null : selection(state, key);
    if (input?.mode !== 'custom' || !input.value.includes(';')) return [state.filters];

    // 空要素と重複を除き、入力順を維持する。区切りだけで無条件検索になるのを防ぐ。
    const values = [...new Set(input.value.split(';').map(value => value.trim()).filter(Boolean))];
    if (!values.length) fail('半角セミコロンの前後にフィルタ値を入力してください。');
    return values.map(value => ({
      ...state.filters,
      [key]: { mode: 'custom', value }
    }));
  }

  /**
   * 選択部門とフィルタ値の組み合わせごとに、各部門固有のviewIdでURLを生成する。
   * @param {Object} state - 画面の選択状態。
   * @returns {Array<Object>} URLとそのリンクに表示する単一部門・単一値の条件。
   */
  function buildURLEntries(state) {
    const list = config.listTypes.find(item => item.id === state.listType);
    if (!list) fail('選択した部門に共通するリスト・ビューがありません。');
    const views = getViews(list);
    const selected = views.find(view => view.key === state.viewKey);
    if (!selected) fail('ビューを選択してください。');

    // 分割はエンコード前に1回だけ行い、他のフィルタ・一致方法・ソートは共通にする。
    const filtersByValue = expandFilterValues(state, list);
    return selectedDepartments(state).flatMap(department => {
      const view = views.find(candidate => candidate.departmentIds.includes(department) &&
        candidate.name === selected.name && candidate.filename === selected.filename);
      if (!view) fail('選択した部門に共通するビューがありません。');

      return filtersByValue.map(filters => {
        const itemState = { ...state, departments: [department], department, viewKey: view.key, filters };
        return { url: buildURL(itemState), state: itemState };
      });
    });
  }

  /** 複数件だけ番号を付けて表示する。コピー用文字列は別に生成する。 */
  function formatURLDisplay(entries) {
    return entries.length === 1 ? entries[0].url
      : entries.map((entry, index) => (index + 1) + '. ' + entry.url).join('\n\n');
  }

  /** 全部門で使用可能な固定候補を取得する。部門専用値の意図しない適用を防ぐ。 */
  function commonOptions(attribute, state) {
    return attribute.options.filter(option =>
      selectedDepartments(state).every(department => getOptions(attribute, department).includes(option)));
  }

  function selectedListOption(state) {
    return JSON.stringify([state.listType, state.viewKey]);
  }

  /**
   * リストの所属部門・使用可能フィルタの参照を検証する。
   * @returns {void}
   */
  function validateListRelations() {
    const filters = new Set(config.filters.map(f => f.key));
    for (const list of config.listTypes) {
      getViews(list);
      const keys = list.filterKeys;
      if (!Array.isArray(keys) || new Set(keys).size !== keys.length ||
          keys.some(key => !filters.has(key))) {
        fail('リスト「' + list.name + '」のfilterKeysを確認してください。');
      }

      // 複数値を許可する場合は、このリストに表示する属性キーを文字列で1つだけ指定する。
      const key = list.allowMultiValueFilterKey;
      if (key !== undefined && (typeof key !== 'string' || !keys.includes(key))) {
        fail('リスト「' + list.name + '」のallowMultiValueFilterKeyにはfilterKeys内のキーを1つ指定してください。');
      }
    }
  }

  /** @param {string} departmentId - 部門ID。 @returns {Array<Object>} 所属リストの候補。 */
  function getLists(departmentId) {
    return config.listTypes.filter(list => getViews(list).some(view => view.departmentIds.includes(departmentId)));
  }

  /** @param {Object} state - 選択状態。 @returns {Array<Object>} 現在のリストで有効な一般フィルタ。 */
  function activeFilters(state) {
    const list = getLists(state.department).find(item => item.id === state.listType);
    return list ? list.filterKeys.map(key => config.filters.find(f => f.key === key)) : [];
  }

  /** @param {Object} state - 選択状態。 @returns {Array<Object>} URLに使うグループと有効フィルタ。 */
  function queryAttributes(state) {
    return activeFilters(state);
  }

  /** @param {Object} state - 選択状態。 @param {string} key - 属性キー。 @returns {Object} 選択値。 */
  function selection(state, key) {
    return state.filters[key];
  }

  /** @param {Object} state - 更新対象。 @param {string} key - 属性キー。 @param {Object} value - 選択値。 @returns {void} */
  function setSelection(state, key, value) {
    state.filters[key] = value;
  }

  /**
   * 部門・リストの連動を正規化する。使用不可になった条件は指定なしへ戻す。
   * @param {Object} state - 更新対象の選択状態。
   * 選択部門に共通するビュー・候補に絞り、代表部門を選択順の先頭へ合わせる。
   * @returns {void}
   */
  function normalizeCurrent(state) {
    const oldList = config.listTypes.find(item => item.id === state.listType);
    const oldView = oldList ? getViews(oldList).find(view => view.key === state.viewKey) : null;
    state.departments = [...selectedDepartments(state)];
    state.department = state.departments[0];
    const options = commonListOptions(state);
    const selected = options.find(option => option.listId === state.listType && option.viewKey === state.viewKey)
      ?? options.find(option => option.listId === state.listType && oldView &&
        getViews(oldList).some(view => view.key === option.viewKey &&
          view.name === oldView.name && view.filename === oldView.filename))
      ?? options.find(option => option.listId === state.listType)
      ?? options[0];
    state.listType = selected?.listId ?? null;
    state.viewKey = selected?.viewKey ?? '';
    const active = new Set(activeFilters(state).map(f => f.key));
    for (const f of config.filters) {
      const selected = state.filters[f.key];
      const unavailable = selected?.mode === 'preset' &&
        !commonOptions(f, state).some(option => option.id === selected.value);
      if (!active.has(f.key) || unavailable) {
        state.filters[f.key] = { mode: 'none', value: '' };
      }
    }
    state.matches ??= {};
    for (const key of Object.keys(state.matches)) {
      if (!active.has(key)) delete state.matches[key];
    }
    if (state.sort && !active.has(state.sort.key)) {
      state.sort = null;
    }
  }

  /**
   * config.jsの設定値とIDの一意性を起動時に検証する。
   *
   * @returns {void}
   * @throws {Error} ベースURL・属性・候補の設定が不正な場合。
   */
  function validateConfig() {
    if (!isObject(config) || !Array.isArray(config.baseUrls) || config.baseUrls.length !== 1) {
      fail('config.js の baseUrls に1つのベースURLを設定してください。');
    }

    // HTTP(S)のベースURLだけを許可し、クエリや認証情報の混入を防ぐ。
    const base = new URL(config.baseUrls[0].id);
    if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
      fail('ベースURLはクエリ・認証情報なしのHTTP(S) URLにしてください。');
    }

    // 部門とリストの候補を検証する。IDの一意性は各属性内で判定する。
    for (const items of [config.departments, config.listTypes]) {
      if (!Array.isArray(items) || !items.length) {
        fail('部門・リスト種類の候補が必要です。');
      }
      const ids = new Set();
      for (const item of items) {
        text(item.name);
        // 部門IDはパス、リストIDは保存・選択用の識別子として個別に検証する。
        text(item.id);
        if (items === config.departments) {
          // TOPサイトを表す空IDも、後続の重複チェックの対象にする。
          if (item.id !== '') path(item.id);
        } else {
          if (!item.id.trim()) fail('リストのidには空でない識別子を指定してください。');
          // idへのフォールバックは行わず、URLには必ずpathを使用する。
          if (typeof item.path !== 'string' || !item.path) {
            fail('リスト「' + item.name + '」のpathに相対パスを指定してください。');
          }
          path(item.path);
        }
        if (ids.has(item.id)) {
          fail('設定IDが重複しています。');
        }
        ids.add(item.id);
      }
    }
    if (!Array.isArray(config.filters)) {
      fail('filtersを配列で設定してください（0件でも構いません）。');
    }

    // フィルタは保存キーとSharePoint列内部名の両方を一意にする。
    const keys = new Set(),
      columns = new Set();
    for (const f of config.filters) {
      if (!/^[a-z][a-z0-9_]*$/i.test(f.key) || keys.has(f.key) || columns.has(f.id) ||
          ['department', 'listType', 'constructor', 'prototype'].includes(f.key)) {
        fail('フィルタキー・内部名を一意にしてください。');
      }
      inputHistoryId(f);
      keys.add(f.key);
      columns.add(f.id);
      text(f.name);
      text(f.id);
      if (!f.id || !Array.isArray(f.options)) {
        fail('フィルタ設定が不正です。');
      }
      const ids = new Set();
      for (const o of f.options) {
        text(o.name);
        text(o.id);
        if (!o.id || ids.has(o.id)) {
          fail('候補値が空または重複しています。');
        }
        ids.add(o.id);
      }
    }
  }

  // 不正な設定では操作を停止し、原因を通知する。
  try {
    validateConfig();
    validateOptionDepartments();
    validateListRelations();
  } catch (error) {
    notify('設定エラー：' + error.message);
    document.querySelectorAll('button').forEach(b => b.disabled = true);
    return;
  }

  /** フィルター候補の所属部門を検証する。省略した候補は全部門共通。 */
  function validateOptionDepartments() {
    const departments = new Set(config.departments.map(department => department.id));
    for (const filter of config.filters) {
      for (const option of filter.options) {
        if (option.departmentId !== undefined && !departments.has(option.departmentId)) {
          fail('候補「' + option.name + '」のdepartmentIdを確認してください。');
        }
      }
    }
  }

  /** 部門専用候補と全部門共通候補を定義順に返す。空文字はTOP部門。 */
  function getOptions(attribute, departmentId) {
    return attribute.options.filter(option =>
      option.departmentId === undefined || option.departmentId === departmentId);
  }

  /**
   * 初期選択状態を新規作成する。部門とリストは先頭候補を使用する。
   *
   * @returns {Object} 全フィルタが指定なし、エンコードありの状態。
   */
  function defaults() {
    return {
      department: config.departments[0].id,
      departments: [config.departments[0].id],
      listType: getLists(config.departments[0].id)[0]?.id ?? null,
      viewKey: getLists(config.departments[0].id)[0] ? getView(getLists(config.departments[0].id)[0], '', config.departments[0].id).key : '',
      encode: true,
      urlFormat: 'query',
      matches: {},
      sort: null,
      filters: Object.fromEntries(config.filters.map(f => [f.key, {
        mode: 'none',
        value: ''
      }]))
    };
  }

  // ファイルやlocalStorageからの入力はホワイトリストで再構築する。

  /**
   * 選択状態を現在の設定と照合し、許可した項目だけで再構築する。
   *
   * @param {Object} value - 保存データまたはインポート内の選択状態。
   * @returns {Object} 検証済みの新しい選択状態。
   * @throws {Error} 不正形式や現在の設定にないIDを検出した場合。
   */
  function validateState(value) {
    if (!isObject(value) || typeof value.encode !== 'boolean' || !isObject(value.filters)) {
      fail('選択状態の形式が不正です。');
    }
    if (!config.departments.some(o => o.id === value.department) || (value.listType !== null && !config.listTypes.some(o => o.id === value.listType))) {
      fail('部門またはリスト種類が現在のconfig.jsに存在しません。');
    }
    if (value.urlFormat !== undefined && !['query', 'inplviewHash'].includes(value.urlFormat)) {
      fail('URL形式が不正です。');
    }
    const departments = value.departments ?? [value.department];
    if (!Array.isArray(departments) || !departments.length ||
        new Set(departments).size !== departments.length ||
        departments.some(id => !config.departments.some(d => d.id === id))) {
      fail('選択部門の形式が不正です。');
    }
    const result = {
      department: departments[0],
      departments: [...departments],
      listType: value.listType,
      viewKey: text(value.viewKey ?? ''),
      encode: value.encode,
      urlFormat: value.urlFormat ?? 'query',
      filters: {},
      matches: {},
      sort: null
    };
    for (const f of config.filters) {
      // 設定に追加したフィルタは、旧保存データに存在しなければ指定なしで補完。
      // 設定から削除したフィルタは、この再構築の対象外となる。
      const v = Object.prototype.hasOwnProperty.call(value.filters, f.key)
        ? value.filters[f.key] : { mode: 'none', value: '' };
      if (!isObject(v) || !['none', 'preset', 'custom'].includes(v.mode)) {
        fail('フィルタの形式が不正です。');
      }
      text(v.value);
      if (v.mode === 'preset' && !f.options.some(o => o.id === v.value)) {
        fail('履歴の候補値が現在のconfig.jsに存在しません。');
      }
      setSelection(result, f.key, {
        mode: v.mode,
        value: v.mode === 'none' ? '' : v.value
      });
    }
    if (value.matches !== undefined && !isObject(value.matches)) {
      fail('一致方法の形式が不正です。');
    }
    const attributes = config.filters;
    for (const f of attributes) {
      const operator = value.matches?.[f.key] ?? 'Eq';
      if (!Object.prototype.hasOwnProperty.call(MATCH_LABELS, operator)) {
        fail('一致方法が不正です。');
      }
      result.matches[f.key] = operator;
    }
    if (value.sort != null) {
      if (!isObject(value.sort) || !['Desc', 'Asc'].includes(value.sort.direction)) {
        fail('ソート条件の形式が不正です。');
      }
      if (attributes.some(f => f.key === value.sort.key)) {
        result.sort = { key: value.sort.key, direction: value.sort.direction };
      }
    }
    return result;
  }

  /**
   * 保存・インポートされた入力候補を検証する。旧データでは空で補完する。
   * @param {Object|undefined} value - 保存IDと文字列配列の辞書。
   * @param {boolean} [legacy=false] - 旧形式の属性key単位から移行するか。
   * @returns {Object} 現在使用するhistory_idだけを含む候補辞書。
   */
  function validateInputHistory(value, legacy = false) {
    if (value !== undefined && !isObject(value)) fail('入力候補の形式が不正です。');
    const result = Object.fromEntries(config.filters.map(f => [inputHistoryId(f), []]));
    for (const f of config.filters) {
      const id = inputHistoryId(f);
      // v1/v2は属性key単位。v3はhistory_id単位なので、他の属性keyと混同しない。
      const sourceKey = legacy ? f.key : id;
      const values = value && Object.prototype.hasOwnProperty.call(value, sourceKey) ? value[sourceKey] : [];
      if (!Array.isArray(values) || values.length > MAX_INPUT_HISTORY) {
        fail('入力候補は保存単位ごとに50件以内の配列にしてください。');
      }
      values.forEach(v => text(v));
      // 旧履歴の共有化では定義順に統合し、各属性内の新しい順序を保つ。
      result[id] = [...new Set([...result[id], ...values.filter(v => v.trim() !== '')])]
        .slice(0, MAX_INPUT_HISTORY);
    }
    return result;
  }

  /**
   * 入力履歴の共有IDを取得・検証する。省略した設定は従来のkeyを利用する。
   * @param {Object} filter - フィルタ定義。
   * @returns {string} 保存と候補表示に共通で使うID。
   */
  function inputHistoryId(filter) {
    const id = filter.history_id === undefined ? filter.key : filter.history_id;
    text(id);
    if (!id.trim() || ['__proto__', 'constructor', 'prototype'].includes(id)) {
      fail('フィルタ「' + filter.name + '」のhistory_idに空でない識別子を指定してください。');
    }
    return id;
  }

  /**
   * URLに使用した直接入力を記憶する。定義済み候補・未使用属性・空白のみは除外。
   * @param {Object} state - コピーまたは開く操作が成功した時点の条件。
   * @returns {void}
   */
  function rememberInputs(state) {
    for (const f of activeFilters(state)) {
      const selected = selection(state, f.key);
      if (selected?.mode !== 'custom' || !selected.value.trim()) continue;
      const id = inputHistoryId(f);
      const previous = data.inputHistory[id] || [];
      data.inputHistory[id] = [selected.value, ...previous.filter(v => v !== selected.value)]
        .slice(0, MAX_INPUT_HISTORY);
    }
  }

  /**
   * フォーカス時に入力候補を表示する。DOMのtextContentを使い入力値を安全に表示する。
   * @param {HTMLInputElement} input - 直接入力欄。
   * @param {string} key - 入力履歴の共有ID。
   * @returns {HTMLElement} 入力欄の直後に配置する候補領域。
   */
  function createInputSuggestions(input, key) {
    const panel = document.createElement('div');
    panel.className = 'input-suggestions';
    panel.id = input.id + '-suggestions';
    panel.setAttribute('popover', 'manual');
    panel.setAttribute('role', 'group');
    panel.setAttribute('aria-label', '過去の入力候補');
    input.autocomplete = 'off';
    input.setAttribute('aria-controls', panel.id);

    // Popoverのトップレイヤーへ表示し、祖先のoverflowによる切り取りを避ける。
    // DOM上は入力欄の直後に置くため、Tabで候補へ移動できる。
    let listeners = null;
    const close = () => {
      if (panel.matches(':popover-open')) panel.hidePopover();
      listeners?.abort();
      listeners = null;
      if (closeInputSuggestions === close) closeInputSuggestions = null;
    };

    // 入力欄の上下の空き領域を比較し、ウィンドウ内に収まる位置へ配置する。
    const position = () => {
      const rect = input.getBoundingClientRect();
      const margin = 8;
      const gap = 4;
      const width = document.documentElement.clientWidth;
      const height = document.documentElement.clientHeight;
      const below = Math.max(0, height - rect.bottom - margin - gap);
      const above = Math.max(0, rect.top - margin - gap);
      const upwards = below < 160 && above > below;
      panel.style.width = Math.min(Math.max(rect.width, 180), width - margin * 2) + 'px';
      panel.style.maxHeight = Math.min(240, upwards ? above : below) + 'px';
      panel.style.left = Math.max(margin, Math.min(rect.left, width - panel.offsetWidth - margin)) + 'px';
      panel.style.top = (upwards ? rect.top - gap - panel.offsetHeight : rect.bottom + gap) + 'px';
    };

    // フォーカス時は全候補、入力中は部分一致する候補を表示する。
    const show = (filter = '') => {
      panel.replaceChildren();
      for (const value of data.inputHistory[key] || []) {
        if (filter && !value.includes(filter)) continue;
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = value;
        button.addEventListener('click', () => {
          input.value = value;
          input.focus();
          input.dispatchEvent(new Event('input', { bubbles: true }));
          close();
        });
        panel.append(button);
      }
      if (!panel.childElementCount) {
        close();
        return;
      }
      if (closeInputSuggestions !== close) {
        closeInputSuggestions?.();
        closeInputSuggestions = close;
      }
      if (!panel.matches(':popover-open')) panel.showPopover();
      position();
      if (!listeners) {
        listeners = new AbortController();
        const options = { signal: listeners.signal };
        // 列・ページのスクロール時は閉じ、元の入力欄と離れて表示されるのを防ぐ。
        document.addEventListener('scroll', event => {
          if (!panel.contains(event.target)) close();
        }, { ...options, capture: true });
        window.addEventListener('resize', close, options);
        document.addEventListener('pointerdown', event => {
          if (event.target !== input && !panel.contains(event.target)) close();
        }, options);
      }
    };
    input.addEventListener('focus', () => show());
    input.addEventListener('input', () => show(input.value));
    const dismiss = event => {
      if (event.key === 'Escape') close();
    };
    input.addEventListener('keydown', dismiss);
    panel.addEventListener('keydown', dismiss);
    const blur = event => {
      if (event.relatedTarget !== input && !panel.contains(event.relatedTarget)) close();
    };
    input.addEventListener('blur', blur);
    panel.addEventListener('focusout', blur);
    return panel;
  }

  /**
   * 保存データ全体と履歴を検証する。入力オブジェクトは直接採用しない。
   *
   * @param {Object} data - JSONから読み込んだ保存データ。
   * @returns {Object} 検証済みの現在値と履歴。
   * @throws {Error} バージョン、件数、URL、選択状態などが不正な場合。
   */
  function validateData(data) {
    if (!isObject(data) || data.app !== 'sharepoint-url-builder' || ![1, 2, 3, 4].includes(data.version) || !Array
      .isArray(data.history) || data.history.length > MAX_HISTORY) {
      fail('対応するエクスポートファイルではありません。');
    }
    return {
      app: data.app,
      version: 4,
      current: validateState(data.current),
      inputHistory: validateInputHistory(data.inputHistory, data.version < 3),
      history: data.history.map(h => {
        if (!isObject(h) || !['copy', 'open'].includes(h.action) || typeof h.time !==
          'string' || !Number.isFinite(Date.parse(h.time))) {
          fail('履歴の形式が不正です。');
        }
        text(h.url, 20000);
        const url = new URL(h.url);
        if (!['http:', 'https:'].includes(url.protocol)) {
          fail('履歴URLが不正です。');
        }
        return {
          time: h.time,
          action: h.action,
          url: h.url,
          state: validateState(h.state)
        };
      })
    };
  }

  // アプリ全体の可変状態。currentとhistoryをまとめて保存・入出力する。

  // current: departments（選択順）/ department（代表部門）/ listType / viewKey / urlFormat / encode / filters / matches / sort。

  // filtersの各値: { mode: 'none'|'preset'|'custom', value: string }。

  // historyの各項目: { action, url, state, time: ISO日時 }。
  let data = {
    app: 'sharepoint-url-builder',
    version: 4,
    current: defaults(),
    inputHistory: validateInputHistory(),
    history: []
  };

  // 起動時だけ保存データを読む。復元失敗時は初期値を残し、警告する。
  try {
    const saved = localStorage.getItem(KEY);
    if (saved) {
      data = validateData(JSON.parse(saved));
      normalizeCurrent(data.current);
    }
  } catch (error) {
    $('storageWarning').hidden = false;
    $('storageWarning').textContent = '保存データを復元できません：' + error.message +
      ' 設定変更後は対応する設定JSに戻して再読み込みしてください。操作すると現在の内容で保存されます。';
  }

  /**
   * 現在の状態と履歴をlocalStorageへ保存する。失敗時は警告を表示する。
   *
   * @returns {boolean} 保存成功時true、容量制限やアクセス制限などで失敗時false。
   */
  function save() {
    try {
      localStorage.setItem(KEY, JSON.stringify(data));
      $('storageWarning').hidden = true;
      return true;
    } catch (_) {
      $('storageWarning').hidden = false;
      $('storageWarning').textContent = 'localStorageに保存できません。この画面では利用できますが、閉じる前にエクスポートしてください。';
      return false;
    }
  }

  /**
   * 選択状態とリストごとの表示ページからURLを組み立てる。通信は行わない。
   *
   * @param {Object} state - 検証済みの選択状態。
   * @returns {string} 指定条件だけを連番で含むURL。
   * @throws {Error} パスやエンコード対象が不正な場合。
   */
  function buildURL(state) {
    const list = getLists(state.department).find(item => item.id === state.listType);
    if (!list) {
      fail('この部門で利用できるリスト種類がありません。');
    }
    const base = new URL(config.baseUrls[0].id).href.replace(/\/+$/, '');
    // 空の部門IDでは階層自体を省略し、余分なスラッシュを挿入しない。
    const departmentPath = state.department === '' ? '' : '/' + path(state.department);
    // listTypeは識別子。URL用の相対パスは選択された設定のpathから取得する。
    const page = parseViewFilename(getViewPage(list, state.viewKey, state.department));
    const target = base + departmentPath + '/' + path(list.path) + '/' + page.pathname;

    // クエリの組と連番カウンタ。未指定の条件には番号を割り当てない。
    const pairs = [];
    let n = 0;

    /**
     * クエリの値だけを選択されたエンコード方針で変換する。
     * @param {string} value - 列内部名またはフィルタ値。
     * @returns {string} クエリへ挿入する文字列。
     */
    const hashMode = state.urlFormat === 'inplviewHash';
    // ハッシュ形式では内部クエリの値を必ずエンコードする。
    const enc = value => (hashMode || state.encode) ? encodeURIComponent(value) : value;
    for (const f of queryAttributes(state)) {
      const v = selection(state, f.key);
      if (v.mode === 'none' || v.value === '') {
        continue;
      }
      n++;
      pairs.push('FilterField' + n + '=' + enc(f.id),
        'FilterValue' + n + '=' + enc(v.value));
      const operator = state.matches?.[f.key] ?? 'Eq';
      if (!hashMode && operator !== 'Eq') pairs.push('FilterOp' + n + '=' + operator);
    }
    const sortAttribute = queryAttributes(state).find(f => f.key === state.sort?.key);
    if (hashMode && sortAttribute) {
      pairs.push('SortField=' + enc(sortAttribute.id), 'SortDir=' + state.sort.direction);
    }
    if (hashMode) {
      // 値内のハイフンを二重化して区切りと区別し、内部クエリをハッシュ用に符号化。
      // GUID直後の「=」は未エンコード。条件なしでは余分なハッシュを付けない。
      const payload = pairs.map(pair => pair.replace(/-/g, '--')).join('-');
      return target + (page.query ? '?' + page.query : '') + (pairs.length
        ? '#InplviewHash' + getView(list, state.viewKey, state.department).viewId + '=' + encodeURIComponent(payload)
        : page.fragment);
    }
    const query = mergeViewQuery(page.query, pairs);
    return target + (query ? '?' + query : '') + page.fragment;
  }

  /**
   * 部門・リスト・有効なフィルタを人が読める表示名で要約する。
   *
   * @param {Object} state - 現在の設定に対応する選択状態。
   * @returns {string} スラッシュで区切った条件の説明。
   */
  function description(state) {
    const parts = [selectedDepartments(state).map(id => config.departments.find(o => o.id === id).name).join('・'), config.listTypes
      .find(o => o.id === state.listType)?.name ?? 'リストなし'
    ];
    const list = config.listTypes.find(item => item.id === state.listType);
    if (list && getLists(state.department).includes(list) && getView(list, state.viewKey, state.department).name) parts[1] += '（' + getView(list, state.viewKey, state.department).name + '）';
    for (const f of queryAttributes(state)) {
      const v = selection(state, f.key);
      if (v.mode !== 'none' && v.value !== '') {
        parts.push(f.name + '：' + (v.mode === 'preset' ? f
          .options.find(o => o.id === v.value).name : v.value) +
          (state.urlFormat === 'inplviewHash' ? '' : '（' + MATCH_LABELS[state.matches?.[f.key] ?? 'Eq'] + '）'));
      }
    }
    const sorted = queryAttributes(state).find(f => f.key === state.sort?.key);
    if (state.urlFormat === 'inplviewHash' && sorted) parts.push('ソート：' + sorted.name + '・' + (state.sort.direction === 'Desc' ? '降順' : '昇順'));
    return parts.join(' / ');
  }

  /**
   * 部門名・リスト種類名（ビュー名付き）・有効なフィルタ値を、画面の属性順に文字列化する。
   * 候補は表示名、直接入力は入力文字列を使い、指定なし・空文字は除外する。
   * @param {Object} state - 現在の選択状態、または履歴に保存された選択状態。
   * @returns {string} 属性名を含まない「 / 」区切りの条件。対象がなければ空文字。
   */
  function conditionsText(state) {
    const values = [];

    // 複数部門は1つの属性値としてまとめ、TOPの空IDも表示名へ変換する。
    const departments = selectedDepartments(state)
      .map(id => config.departments.find(department => department.id === id)?.name ?? id)
      .join('・');
    if (departments) values.push(departments);

    // 対象の選択状態からビューを解決し、リスト種類名の直後へ半角かっこで追加する。
    const list = config.listTypes.find(item => item.id === state.listType);
    if (list) {
      const view = getView(list, state.viewKey, state.department);
      values.push(list.name + '(' + view.name + ')');
    }

    // 指定されたフィルタ値を後ろへ続ける。
    for (const attribute of queryAttributes(state)) {
      const selected = selection(state, attribute.key);
      if (!selected || selected.mode === 'none' || selected.value === '') continue;

      // 内部IDではなく画面の表示名をコピーする。直接入力の記号・空白は維持する。
      const value = selected.mode === 'preset'
        ? attribute.options.find(option => option.id === selected.value)?.name ?? selected.value
        : selected.value;
      values.push(value);
    }
    return values.join(' / ');
  }

  /**
   * 表示名とクリック処理を持つボタンを生成する。
   *
   * @param {string} label - ボタンに表示する文字列。
   * @param {Function} action - クリック時の処理。
   * @param {boolean} [selected] - 指定時のみ選択状態をaria-pressedへ反映。
   * @returns {HTMLButtonElement} 未配置のボタン要素。
   */
  function button(label, action, selected) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    if (selected !== undefined) {
      b.setAttribute('aria-pressed', String(selected));
    }
    b.addEventListener('click', action);
    return b;
  }

  /**
   * フィルタ値が指定されている列の背景を更新する。必須の部門・リスト列は対象外。
   * 指定なし・空文字は解除し、URLへ渡される値（「0」や空白を含む）に合わせて判定する。
   * @returns {void}
   */
  function updateConditionHighlights() {
    const activeKeys = new Set(activeFilters(data.current).map(attribute => attribute.key));
    for (const column of $('columns').children) {
      const key = column.getAttribute('data-attribute-key');
      const selected = activeKeys.has(key) ? selection(data.current, key) : null;
      const specified = !!selected && selected.mode !== 'none' && selected.value !== '';

      // DOMを再生成せずクラスだけを変更し、スクロール位置・入力フォーカスを維持する。
      column.classList.toggle('has-condition', specified);
    }
  }

  /** トグルの表示のみを更新し、各列のスクロールとフォーカスを維持する。 */
  function updateAttributeToggles() {
    const hashMode = data.current.urlFormat === 'inplviewHash';
    document.querySelectorAll('[data-sort-key]').forEach(b => {
      // visibilityで空間を残し、disabledでキーボード・プログラムからの操作も抑止する。
      b.classList.toggle('unavailable-toggle', !hashMode);
      b.disabled = !hashMode;
      const key = b.dataset.sortKey;
      const direction = data.current.sort?.key === key ? data.current.sort.direction : null;
      b.textContent = 'ソート：' + (direction === 'Desc' ? '降順 ↓' : direction === 'Asc' ? '昇順 ↑' : '指定なし');
      b.setAttribute('aria-pressed', String(direction !== null));
    });
    document.querySelectorAll('[data-match-key]').forEach(b => {
      b.classList.toggle('unavailable-toggle', hashMode);
      b.disabled = hashMode;
      const operator = data.current.matches[b.dataset.matchKey] ?? 'Eq';
      b.textContent = '一致方法：' + MATCH_LABELS[operator];
      b.setAttribute('aria-pressed', String(operator !== 'Eq'));
    });
  }

  /** 属性の並べ替えと一致方法を循環切替するボタンを作成する。 */
  function attributeToggles(f) {
    const controls = document.createElement('div');
    controls.className = 'attribute-toggles';
    const sortButton = button('', () => {
      if (data.current.urlFormat !== 'inplviewHash') return;
      const previous = data.current.sort;
      const direction = previous?.key === f.key ? previous.direction : null;
      const next = { none: 'Desc', Desc: 'Asc', Asc: null }[direction ?? 'none'];
      data.current.sort = next ? { key: f.key, direction: next } : null;
      updateAttributeToggles();
      save();
      updateURL();
    });
    sortButton.dataset.sortKey = f.key;
    sortButton.title = f.name + 'のソート：降順 → 昇順 → 指定なし';
    const matchButton = button('', () => {
      if (data.current.urlFormat === 'inplviewHash') return;
      const previous = data.current.matches[f.key] ?? 'Eq';
      data.current.matches[f.key] = { Eq: 'Contains', Contains: 'BeginsWith', BeginsWith: 'Eq' }[previous];
      updateAttributeToggles();
      save();
      updateURL();
    });
    matchButton.dataset.matchKey = f.key;
    matchButton.title = f.name + 'の一致方法：含む → 始まる → 一致';
    controls.append(sortButton, matchButton);
    return controls;
  }

  /**
   * 設定数に応じた属性列を描画する。操作中の列はDOMを維持する。
   * @param {string|null} [preserveKey=null] - 再生成しない属性キー。初回・復元時は全列を更新。
   * @returns {void}
   */
  function renderColumns(preserveKey = null) {
    closeInputSuggestions?.();
    // 復元・インポート・設定変更後も、現在使用できる条件だけを残す。
    normalizeCurrent(data.current);
    const container = $('columns');
    const horizontalPosition = container.scrollLeft;
    const preserved = Array.from(container.children)
      .find(column => column.getAttribute('data-attribute-key') === preserveKey);
    const verticalPosition = preserved?.scrollTop ?? 0;

    // 操作した列を取り外さず、他の列だけを削除する。フォーカスも維持される。
    for (const column of Array.from(container.children)) {
      if (column !== preserved) {
        column.remove();
      }
    }

    // 配列の順番が左から右への表示順となる。先頭2列だけが必須。
    const attributes = [{
      key: 'department',
      name: '部門（Shiftで範囲選択）',
      options: config.departments
    }, {
      key: 'listType',
      name: 'リスト種類',
      options: commonListOptions(data.current)
    }, ...activeFilters(data.current)];
    const selectedList = config.listTypes.find(list => list.id === data.current.listType);
    attributes.forEach((f, index) => {
      if (preserved && f.key === preserveKey) {
        return;
      }

      // 属性列の見出しと、選択ボタンを入れる領域を生成する。
      const box = document.createElement('div');
      box.className = 'column';
      box.setAttribute('data-attribute-key', f.key);
      const title = document.createElement('h3');
      const step = document.createElement('span');
      step.className = 'step';
      step.textContent = String(index + 1).padStart(2, '0') + (index < 2 ? ' / 必須' : ' / 任意');
      title.append(step, document.createTextNode(f.name));
      box.append(title);
      const choices = document.createElement('div');
      choices.className = 'choices';
      choices.setAttribute('role', 'group');
      choices.setAttribute('aria-label', f.name);
      const filter = index >= 2;
      const current = filter ? selection(data.current, f.key) : null;
      if (filter) box.append(attributeToggles(f));

      /**
       * この属性の選択値を更新し、保存して画面へ反映する。
       * @param {string} value - 設定IDまたは入力値。
       * @param {string} mode - フィルタの選択方式（必須属性では未使用）。
       * @param {boolean} [rangeSelection=false] - Shiftクリック時に部門を範囲選択する。
       * @returns {void}
       */
      const set = (value, mode, rangeSelection = false) => {
        if (filter) {
          setSelection(data.current, f.key, { mode, value });
        } else {
          if (f.key === 'listType') {
            [data.current.listType, data.current.viewKey] = JSON.parse(value);
          } else {
            if (rangeSelection) {
              selectDepartmentRange(data.current, value);
            } else {
              // 通常クリックは既存の複数選択を解除し、この部門だけへ切り替える。
              data.current.departments = [value];
            }
          }
          normalizeCurrent(data.current);
        }
        // 選択した列ではDOMを作り直さず、選択表示と入力欄だけを書き換える。
        const selected = filter ? selection(data.current, f.key) : null;
        const options = commonOptions(f, data.current);
        choices.querySelectorAll('button').forEach((candidate, buttonIndex) => {
          let pressed;
          if (!filter) {
            pressed = f.key === 'department' ? selectedDepartments(data.current).includes(options[buttonIndex].id)
              : options[buttonIndex].id === selectedListOption(data.current);
          } else if (buttonIndex === 0) {
            pressed = selected.mode === 'none';
          } else if (buttonIndex === options.length + 1) {
            pressed = selected.mode === 'custom';
          } else {
            pressed = selected.mode === 'preset' && options[buttonIndex - 1].id === selected.value;
          }
          candidate.setAttribute('aria-pressed', String(pressed));
        });
        if (filter) {
          $('input-' + f.key).value = selected.mode === 'custom' ? selected.value : '';
        }

        save();
        renderColumns(f.key);
        updateURL();
      };

      // 任意属性は指定なし・候補・直接入力、必須属性は候補のみを並べる。
      if (filter) {
        choices.append(button('指定なし', () => set('', 'none'), current.mode ===
          'none'));
      }
      for (const o of commonOptions(f, data.current)) {
        const selected = filter ? current.mode === 'preset' && current.value === o.id
          : f.key === 'department' ? selectedDepartments(data.current).includes(o.id)
          : o.id === selectedListOption(data.current);
        const choice = button(o.name, event => set(o.id, 'preset', event?.shiftKey === true), selected);
        if (f.key === 'department') {
          choice.title = 'クリック：この部門のみ選択・起点に設定／Shift＋クリック：起点からここまで範囲選択';
        }
        if (f.key === 'listType' && o.viewName) {
          const viewName = document.createElement('small');
          viewName.className = 'list-view-name';
          viewName.textContent = o.viewName;
          choice.append(viewName);
          choice.classList.add('list-view-choice');
        }
        choices.append(choice);
      }
      if (filter) {
        choices.append(button('直接入力', () => {
          // DOMを維持するため、描画時の値ではなく最新の状態を参照する。
          const latest = selection(data.current, f.key);
          set(latest.mode === 'custom' ? latest.value : '', 'custom');
          $('input-' + f.key).focus();
        }, current.mode === 'custom'));
      }
      box.append(choices);
      if (f.key === 'listType' && f.options.length === 0) {
        const hint = document.createElement('p');
        hint.className = 'hint';
        hint.textContent = '選択部門に共通するリスト・ビューがありません。部門の選択を変更してください。';
        box.append(hint);
      }

      // 任意属性には自由入力欄を設ける。入力時は自動でcustomへ切り替える。
      if (filter) {
        const label = document.createElement('label');
        label.className = 'custom-label';
        label.htmlFor = 'input-' + f.key;
        const multiValue = selectedList?.allowMultiValueFilterKey === f.key;
        label.textContent = multiValue ? '複数入力可（半角 ; 区切り）' : 'フィルタ値を入力';
        const input = document.createElement('input');
        input.id = label.htmlFor;
        input.type = 'text';
        input.maxLength = 2000;
        input.placeholder = multiValue ? '例 100;200;300' : '番号・文字列';
        input.value = current.mode === 'custom' ? current.value : '';

        // 入力中は列を再描画しないことで、フォーカスとカーソル位置を保つ。
        input.addEventListener('input', () => {
          setSelection(data.current, f.key, { mode: 'custom', value: input.value });
          choices.querySelectorAll('button').forEach((b, i, a) => b.setAttribute(
            'aria-pressed', String(i === a.length - 1)));
          save();
          updateURL();
        });
        box.append(label, input, createInputSuggestions(input, inputHistoryId(f)));
      }
      // 操作した列の手前も、取り外さずに新しい列を差し込める。
      container.insertBefore(box, container.children[index] || null);
    });

    // 列数・幅の変化によるブラウザの自動補正も考慮し、操作列と横位置を復元する。
    if (preserved) {
      preserved.scrollTop = verticalPosition;
    }
    container.scrollLeft = horizontalPosition;
    updateAttributeToggles();
    updateConditionHighlights();
  }

  /**
   * 生成URL・要約・エンコード警告・操作ボタンの状態を更新する。
   *
   * @returns {void}
   */
  function updateURL() {
    // 直接入力・リセット・履歴復元・インポート後も、現在の条件と背景を同期する。
    updateConditionHighlights();
    // 形式切替・保存条件の復元でも列を作り直さず、利用可能な操作を反映する。
    updateAttributeToggles();
    // 固定ビュー名の表示を避け、選択リストの実際のページ名を表示する。
    const list = getLists(data.current.department).find(item => item.id === data.current.listType);
    const viewLabel = $('viewLabel');
    if (viewLabel) {
      viewLabel.textContent = list ? 'ビュー：' + getViewPage(list, data.current.viewKey, data.current.department) : 'ビュー：未選択';
    }
    try {
      const entries = buildURLEntries(data.current);
      $('url').value = formatURLDisplay(entries);
      $('url').rows = Math.min(12, Math.max(3, entries.length * 2));
      $('copy').disabled = false;
      $('copyConditions').disabled = false;
      $('open').disabled = false;
      $('summary').textContent = description(data.current);

      // 未エンコード時にクエリ構造へ影響する文字を検知して注意を表示する。
      const rawRisk = data.current.urlFormat !== 'inplviewHash' && !data.current.encode && queryAttributes(data.current).some(f => {
        const v = selection(data.current, f.key);
        return v.mode !== 'none' && v.value && /[&#%+=\s]/.test(f.id + v.value);
      });
      $('urlWarning').hidden = !rawRisk;
      $('urlWarning').textContent = 'エンコードなしでは &・#・+・%・空白などにより条件が正しく伝わらない場合があります。「あり」を推奨します。';
    } catch (error) {
      $('url').value = '';
      $('summary').textContent = description(data.current);
      $('copy').disabled = true;
      $('copyConditions').disabled = true;
      $('open').disabled = true;
      notify('URL生成エラー：' + error.message);
    }
    const hashMode = data.current.urlFormat === 'inplviewHash';
    document.querySelectorAll('[name=urlFormat]').forEach(r => {
      r.setAttribute('aria-pressed', String(r.value === data.current.urlFormat));
    });
    document.querySelectorAll('[name=encoding]').forEach(r => {
      r.setAttribute('aria-pressed', String((r.value === 'yes') === (hashMode || data.current.encode)));
      r.disabled = hashMode;
    });
  }

  /**
   * 履歴を新しい順に描画し、各行へコピー・開く・条件復元・個別削除ボタンを配置する。
   *
   * @returns {void}
   */
  function renderHistory() {
    // コピーやインポートが演出中に完了しても、描画は削除処理の終了まで待つ。
    if (historyDeleting) {
      return;
    }
    $('history').replaceChildren();
    $('historyCount').textContent = data.history.length + '件';
    $('clear').disabled = !data.history.length;
    if (!data.history.length) {
      const p = document.createElement('p');
      p.className = 'empty';
      p.textContent = 'まだ履歴がありません。URLをコピー、または開くとここに記録されます。';
      $('history').append(p);
    }

    // 保存済みURLはtextContentで表示し、HTMLとして解釈させない。
    data.history.forEach(h => {
      const row = document.createElement('div');
      row.className = 'history-item';
      const time = document.createElement('div');
      time.textContent = new Date(h.time).toLocaleString('ja-JP');
      const action = document.createElement('p');
      action.textContent = h.action === 'copy' ? 'コピー' : '開く';
      time.append(action);
      const details = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = description(h.state);
      const url = document.createElement('code');
      url.textContent = h.url;
      const mode = document.createElement('p');
      mode.textContent = h.state.urlFormat === 'inplviewHash'
        ? 'InplviewHash形式（エンコードあり）'
        : '通常形式／エンコード：' + (h.state.encode ? 'あり' : 'なし');
      details.append(title, mode, url);

      // 履歴の状態を複製して復元し、現在の設定でURLを再生成する。
      const actions = document.createElement('div');
      actions.className = 'history-actions';

      // 保存当時のURLをそのまま操作する。現在の選択条件は変更しない。
      const copyButton = button('URLをコピー', event => copyURL(event.currentTarget, h.url, h.state));
      copyButton.className = 'copy-button';

      // 生成URL欄と同じラベルと強調色を使い、開く対象はこの行のURLに限定する。
      const openButton = button($('open').textContent, () => openURL(h.url, h.state));
      openButton.className = 'primary';
      actions.append(copyButton, openButton);

      // 条件コピーでは履歴の選択状態を使い、現在の選択・履歴の順番は変更しない。
      const copyConditionsButton = button('条件をコピー', event => copyConditions(event.currentTarget, h.state, h.url));
      copyConditionsButton.className = 'copy-button';
      copyConditionsButton.disabled = !conditionsText(h.state);
      actions.append(copyConditionsButton);

      actions.append(button('条件を復元', () => {
        data.current = clone(h.state);
        normalizeCurrent(data.current);
        save();
        renderColumns();
        updateURL();
        notify('履歴の条件を復元しました。URLは現在のconfig.jsから再生成しています。');
        $('selectionTitle').scrollIntoView({
          behavior: 'smooth'
        });
      }));
      // URLではなく対象オブジェクトを指定し、同じURLの旧履歴でも1件だけ削除する。
      const removeButton = button('✖︎', () => deleteHistory(h));
      removeButton.className = 'history-delete';
      removeButton.title = 'この履歴を削除';
      removeButton.setAttribute('aria-label', 'この履歴を削除：' + description(h.state));
      actions.append(removeButton);
      row.append(time, details, actions);
      $('history').append(row);
    });
  }

  /**
   * 行を0.5秒かけて透明化・縮小する。データ自体は変更しない。
   * @param {HTMLElement} row - 削除する履歴行。
   * @returns {Promise<void>} アニメーション終了後に解決する。
   */
  async function animateHistoryRemoval(row) {
    const height = row.getBoundingClientRect().height;
    row.classList.add('history-removing');

    const animation = row.animate([
      { height: height + 'px', opacity: 1 },
      { height: '0px', opacity: 0, paddingTop: '0px', paddingBottom: '0px', borderBottomWidth: '0px' }
    ], {
      duration: HISTORY_DELETE_DURATION,
      easing: 'ease-in-out',
      fill: 'forwards'
    });

    // キャンセル時にも後続の保存・再描画で画面を整える。
    await animation.finished.catch(() => {});
  }

  /**
   * 確認後、対象履歴をアニメーション付きで削除する。
   * @param {Object|null} entry - 1件削除の対象。nullなら現在の履歴を全削除する。
   * @returns {Promise<void>} 削除・保存・再描画の完了時に解決する。
   */
  async function deleteHistory(entry = null) {
    if (historyDeleting || !data.history.length) {
      return;
    }

    const index = entry === null ? 0 : data.history.indexOf(entry);
    if (index < 0) {
      return;
    }

    const message = entry === null
      ? '履歴をすべて削除しますか？'
      : 'この履歴を削除しますか？\n' + description(entry.state);
    if (!confirm(message)) {
      return;
    }

    // 確認時点の対象を固定する。演出中に追加・インポートされた履歴は削除しない。
    const targets = new Set(entry === null ? data.history : [entry]);
    const rows = Array.from($('history').querySelectorAll('.history-item'));
    const removingRows = entry === null ? rows : rows.slice(index, index + 1);
    historyDeleting = true;
    $('clear').disabled = true;
    $('history').setAttribute('aria-busy', 'true');
    $('history').querySelectorAll('button').forEach(b => { b.disabled = true; });

    try {
      // 全削除でも各行を同時に縮めるため、所要時間は合計0.5秒。
      await Promise.all(removingRows.map(animateHistoryRemoval));
      data.history = data.history.filter(item => !targets.has(item));
      save();
      notify(entry === null ? '履歴を削除しました。' : '履歴を1件削除しました。');
    } catch (_) {
      notify('履歴を削除できませんでした。もう一度お試しください。');
    } finally {
      historyDeleting = false;
      $('history').removeAttribute('aria-busy');
      renderHistory();
    }

    // 再描画後、次の行（なければ前の行）の削除ボタンへフォーカスを戻す。
    const remaining = $('history').querySelectorAll('.history-delete');
    const focusTarget = remaining[Math.min(index, remaining.length - 1)] || $('open');
    focusTarget.focus();
  }

  /**
   * 操作したURLを履歴の先頭へ配置し、保存・履歴表示を更新する。
   * 同じURLが存在する場合は重複を除去し、日時・操作・条件を最新化する。
   *
   * @param {"copy"|"open"} action - 操作の種類。
   * @param {string[]} urls - 操作に成功したURLを履歴の表示順に並べた配列。
   * @param {Object} state - 一括操作時点の選択状態。
   * @returns {void}
   */
  function record(action, urls, state) {
    if (!urls.length) return;
    rememberInputs(state);

    // タブごとに履歴全体を再描画せず、成功分だけをまとめて保存・描画する。
    const unique = new Set(urls);
    const time = new Date().toISOString();
    const recent = [...unique].slice(0, MAX_HISTORY).map(url => ({
      action, url, state: clone(state), time
    }));
    const previous = data.history.filter(item => !unique.has(item.url));
    data.history = recent.concat(previous).slice(0, MAX_HISTORY);
    save();
    renderHistory();
  }

  /**
   * 文字列をコピーする。Clipboard APIが使えないローカル環境ではtextareaへ退避する。
   * @param {string} value - クリップボードへ書き込む文字列。
   * @returns {Promise<void>} 成功時に解決し、自動コピーできなければ例外を返す。
   */
  async function copyText(value) {
    try {
      if (!navigator.clipboard?.writeText) throw new Error();
      await navigator.clipboard.writeText(value);
    } catch (_) {
      // URLの文字列コピー用フォールバック。
      const temporary = document.createElement('textarea');
      temporary.value = value;
      document.body.append(temporary);
      try {
        temporary.select();
        if (!document.execCommand('copy')) throw new Error();
      } finally {
        temporary.remove();
      }
    }
  }

  /**
   * HTMLのリンク本文・属性値に使う文字をエスケープする。
   * @param {string} value - 表示名またはURL。
   * @returns {string} HTMLとして解釈されない文字列。
   */
  function escapeHTML(value) {
    const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return value.replace(/[&<>"']/g, character => entities[character]);
  }

  /**
   * 条件文字列とリンク先を確定する。現在条件は部門ごと、履歴は保存URL1件を使う。
   * @param {Object} state - コピー開始時点の選択状態。
   * @param {string|null} storedURL - 履歴の保存URL。nullなら現在条件から生成する。
   * @returns {Object} HTML、プレーンテキスト、失敗時の手動コピー用文字列。
   */
  function conditionsClipboard(state, storedURL = null) {
    const entries = storedURL === null ? buildURLEntries(state) : [{ url: storedURL, state }];
    const links = entries.map(entry => {
      // インポートした履歴も含め、リンク先はHTTP(S)だけを許可する。
      if (!['http:', 'https:'].includes(new URL(entry.url).protocol)) fail('リンク先URLが不正です。');
      const label = conditionsText(entry.state);
      return {
        html: '<a href="' + escapeHTML(entry.url) + '">' + escapeHTML(label) + '</a>',
        manual: label + '\n' + entry.url
      };
    });
    return {
      html: links.map(link => link.html).join('<br>\n'),
      // テキスト専用の貼り付け先では、従来の条件文字列（複数部門は「・」区切り）を使う。
      text: conditionsText(state),
      manual: links.map(link => link.manual).join('\n\n')
    };
  }

  /**
   * copyイベントを使い、ローカルファイルでもHTMLとテキストの両形式をコピーする。
   * @param {Object} content - htmlとtextを持つコピー内容。
   * @returns {void}
   * @throws {Error} コピーイベントまたはコピー処理が利用できない場合。
   */
  function copyRichTextFallback(content) {
    const active = document.activeElement;
    const selection = window.getSelection();
    const ranges = [];
    for (let i = 0; i < (selection?.rangeCount ?? 0); i++) {
      ranges.push(selection.getRangeAt(i).cloneRange());
    }
    const inputSelection = active && typeof active.selectionStart === 'number'
      ? [active.selectionStart, active.selectionEnd, active.selectionDirection] : null;
    const temporary = document.createElement('textarea');
    temporary.value = content.text;
    temporary.style.cssText = 'position:fixed;left:-9999px;top:0;';
    temporary.tabIndex = -1;
    temporary.setAttribute('aria-hidden', 'true');
    let written = false;
    const onCopy = event => {
      if (!event.clipboardData) return;
      event.clipboardData.setData('text/html', content.html);
      event.clipboardData.setData('text/plain', content.text);
      event.preventDefault();
      written = true;
    };

    document.body.append(temporary);
    document.addEventListener('copy', onCopy, true);
    try {
      temporary.select();
      if (!document.execCommand('copy') || !written) throw new Error('HTMLコピーに失敗しました。');
    } finally {
      // 成否にかかわらず一時要素・イベントを除去し、元のフォーカスと選択位置を戻す。
      document.removeEventListener('copy', onCopy, true);
      temporary.remove();
      active?.focus({ preventScroll: true });
      if (inputSelection) active.setSelectionRange(...inputSelection);
      else if (selection) {
        selection.removeAllRanges();
        ranges.forEach(range => selection.addRange(range));
      }
    }
  }

  /**
   * リッチテキストとプレーンテキストを同時にクリップボードへ書き込む。
   * @param {Object} content - htmlとtextを持つコピー内容。
   * @returns {Promise<void>} コピー完了時に解決する。
   */
  async function copyRichText(content) {
    try {
      if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') throw new Error();
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([content.html], { type: 'text/html' }),
        'text/plain': new Blob([content.text], { type: 'text/plain' })
      })]);
    } catch (_) {
      copyRichTextFallback(content);
    }
  }

  /**
   * コピー成功時に、押したボタンの中央から「Copy!」を浮かべる。
   * @param {HTMLButtonElement} trigger - コピー操作を受けたボタン。
   * @returns {void}
   */
  function showCopyAnimation(trigger) {
    // URL履歴の再描画でボタンが移動する前に、ページ上の座標を取得する。
    if (!trigger?.isConnected) return;
    const rect = trigger.getBoundingClientRect();
    const steam = document.createElement('span');
    steam.className = 'copy-steam';
    steam.textContent = 'Copy!';
    steam.setAttribute('aria-hidden', 'true');
    steam.style.left = (rect.left + rect.width / 2 + window.scrollX) + 'px';
    steam.style.top = (rect.top + rect.height / 2 + window.scrollY - 10) + 'px';

    // 各クリックの演出を独立させ、終了または中断時に要素を取り除く。
    const cleanup = () => steam.remove();
    steam.addEventListener('animationend', cleanup, { once: true });
    steam.addEventListener('animationcancel', cleanup, { once: true });
    document.body.append(steam);
  }

  /**
   * 条件を表示名にしたHTMLリンクをコピーする。URL生成履歴には記録しない。
   * @param {HTMLButtonElement} trigger - コピー元のボタン。
   * @param {Object} sourceState - 現在または履歴の選択状態。
   * @param {string|null} [storedURL=null] - 履歴の場合は保存当時のURLをそのまま使う。
   * @returns {Promise<void>} コピー処理完了時に解決する。
   */
  async function copyConditions(trigger, sourceState, storedURL = null) {
    let content;
    try {
      // 非同期処理前にリンクと表示名を確定し、コピー中の選択変更の影響を避ける。
      content = conditionsClipboard(clone(sourceState), storedURL);
    } catch (error) {
      notify('条件リンクを作成できません：' + error.message);
      return;
    }

    try {
      await copyRichText(content);
      showCopyAnimation(trigger);
      notify('条件をHTMLリンクとしてコピーしました。書式を保持して貼り付けてください。');
    } catch (_) {
      // リンク形式で失敗したことを明示し、手動共有用に条件文字列とURLを提示する。
      window.prompt('HTMLリンクを自動コピーできません。以下の条件とURLを Ctrl+C でコピーしてください（プレーンテキスト）。', content.manual);
      notify('HTMLリンクをコピーできませんでした。手動コピーはプレーンテキストになります。');
    }
  }

  /**
   * 指定URLをコピーし、成功した操作を履歴へ記録する。
   * @param {HTMLButtonElement} trigger - コピー元のボタン。
   * @param {string} url - 生成URLまたは履歴に保存されたURL。
   * @param {Object} sourceState - 対象URLの選択条件。
   * @param {Array<Object>|null} [entries=null] - 一括コピー時のURL一覧。履歴はURLごとに記録する。
   * @returns {Promise<void>} コピー処理完了時に解決する。
   */
  async function copyURL(trigger, url, sourceState, entries = null) {
    // 非同期コピー中に画面の条件が変わっても、操作開始時の条件を記録する。
    const state = clone(sourceState);
    const copied = entries ? entries.map(entry => entry.url) : [url];
    try {
      await copyText(url);
      showCopyAnimation(trigger);

      // 元の選択順を履歴の上から維持する。
      record('copy', copied, state);
      notify(copied.length + '件のURLをコピーしました。');
    } catch (_) {
      // 履歴URLと現在の生成URLが異なる場合も、正しい対象を手動コピーできる。
      window.prompt('自動コピーできません。以下のURLを Ctrl+C でコピーしてください。', url);
      notify('自動コピーできませんでした（履歴には未記録）。');
    }
  }

  /**
   * 指定URLを別タブで開き、URL引き渡しに成功した操作を履歴へ記録する。
   * @param {string} url - 生成URLまたは履歴に保存されたURL。
   * @param {Object} sourceState - 対象URLの選択条件。
   * @param {boolean} [batch=false] - 一括操作では呼び出し側で履歴をまとめて保存する。
   * @returns {boolean} 別タブへの引き渡し成功時true。
   */
  function openURL(url, sourceState, batch = false) {
    let tab;
    try {
      tab = window.open('about:blank', '_blank');
    } catch (_) {
      notify('別タブを開けませんでした。ブラウザの設定を確認してください。');
      return false;
    }
    if (!tab) {
      notify('別タブを開けませんでした。Edgeのポップアップ設定を確認してください。');
      return false;
    }

    // 遷移先から元ページを操作できないようopenerを切り離す。
    try {
      tab.opener = null;
      tab.location.replace(url);
      if (batch) return true;
      record('open', [url], sourceState);
      notify('別タブにURLを渡しました。接続結果は別タブで確認してください。');
      return true;
    } catch (_) {
      tab.close();
      notify('URLを開けませんでした。');
      return false;
    }
  }

  /**
   * 全URLを1回のクリップボード操作でコピーする。番号は付けない。
   * @param {MouseEvent} event - URLコピーボタンのクリック。
   * @returns {Promise<void>}
   */
  async function copyCurrentURLs(event) {
    try {
      const state = clone(data.current);
      const entries = buildURLEntries(state);
      await copyURL(event.currentTarget, entries.map(entry => entry.url).join('\n'), state, entries);
    } catch (error) {
      notify('URLをコピーできません：' + error.message);
    }
  }

  /**
   * ユーザー操作の同期処理内で各URLを開く。ブロックされた件数を明示する。
   * @returns {void}
   */
  function openCurrentURLs() {
    try {
      const state = clone(data.current);
      const entries = buildURLEntries(state);
      const successful = [];
      for (const entry of entries) {
        if (openURL(entry.url, state, true)) successful.push(entry.url);
      }
      // 従来どおり最後に開いたURLを履歴の先頭へ置く。
      const opened = successful.length;
      record('open', successful.reverse(), state);
      notify(opened === entries.length
        ? opened + '件のURLを別タブに渡しました。'
        : opened + '件を開きました。' + (entries.length - opened) +
          '件を開けませんでした。Edgeのポップアップ許可を確認してください。「URLをコピー」で全件取得できます。');
    } catch (error) {
      notify('URLを開けません：' + error.message);
    }
  }

  $('copy').addEventListener('click', copyCurrentURLs);
  $('copyConditions').addEventListener('click', event => copyConditions(event.currentTarget, data.current));
  $('open').addEventListener('click', openCurrentURLs);

  /**
   * Enterで現在の生成URLを開く。既存のクリック処理を共用する。
   * @param {KeyboardEvent} event - ページで発生したキー入力。
   * @returns {void}
   */
  function handleOpenShortcut(event) {
    // IME確定、修飾キー付き入力、処理済みイベントは対象外。
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 ||
        event.ctrlKey || event.altKey || event.metaKey ||
        event.shiftKey || event.defaultPrevented) {
      return;
    }

    // リンク・ファイル選択・複数行編集は標準操作を維持する。ボタンは対象に含める。
    const target = event.target;
    if (target instanceof Element &&
        (target.closest('a, select, input[type="file"]') ||
         target.isContentEditable || target.closest('textarea:not([readonly])'))) {
      return;
    }

    // フォーカス中のボタンのクリックやフォーム送信を抑止する。
    // 長押し中・URLを開けない状態でも、元のボタン操作は実行させない。
    event.preventDefault();
    if (event.repeat || $('open').disabled) {
      return;
    }

    $('open').click();
  }

  // ボタン・フィルタ入力欄・ページ背景でEnterを押すと現在の生成URLを開く。
  document.addEventListener('keydown', handleOpenShortcut);

  // URL形式も選択状態・履歴・エクスポートに含めて保存する。
  document.querySelectorAll('[name=urlFormat]').forEach(r => r.addEventListener('click', () => {
    data.current.urlFormat = r.value;
    save();
    updateURL();
  }));

  // エンコード設定変更：選択を保存し、URLを即時再生成する。
  document.querySelectorAll('[name=encoding]').forEach(r => r.addEventListener('click', () => {
    data.current.encode = r.value === 'yes';
    save();
    updateURL();
  }));

  // 条件リセット：履歴は保持し、現在の条件だけを初期値へ戻す。
  $('reset').addEventListener('click', () => {
    data.current = defaults();
    save();
    renderColumns();
    updateURL();
    notify('条件を初期状態に戻しました。');
  });

  // 全削除も個別削除と同じ確認・アニメーション処理を使用する。
  $('clear').addEventListener('click', () => deleteHistory());

  // エクスポート：アプリの保存データをJSON化する。config.jsは含めない。
  $('export').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(data, null, 2)], {
      type: 'application/json'
    });
    const url = URL.createObjectURL(blob),
      a = document.createElement('a');
    a.href = url;
    a.download = 'sharepoint-url-builder-' + new Date().toISOString().replace(/[:.]/g, '-') +
      '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    notify('現在の条件と履歴をエクスポートしました。');
  });

  // インポートボタンから非表示のファイル選択欄を開く。
  $('import').addEventListener('click', () => $('file').click());

  // ファイル読込：サイズ・形式・現在の設定との整合性を検証してから置き換える。
  $('file').addEventListener('change', async event => {

    // 同じファイルを連続選択できるよう、取得後にinputの値をクリアする。
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) {
      return;
    }
    try {
      if (file.size > 10 * 1024 * 1024) {
        fail('ファイルは10MB以下にしてください。');
      }
      const imported = validateData(JSON.parse(await file.text()));
      if (!confirm('現在の選択状態と履歴を置き換えます。履歴 ' + imported.history.length + '件をインポートしますか？')) {
        return;
      }

      // 検証とユーザー確認が完了するまで、現在のデータには触れない。
      data = imported;
      normalizeCurrent(data.current);
      save();
      renderColumns();
      updateURL();
      renderHistory();
      notify('インポートしました。');
    } catch (error) {
      notify('インポートできません。現在の内容は変更していません：' + error.message);
    }
  });

  // 初回描画：復元済みまたは初期状態を画面全体に反映する。
  $('baseLabel').textContent = config.baseUrls[0].name + ' · ' + config.baseUrls[0].id;
  renderColumns();
  updateURL();
  renderHistory();
})();
