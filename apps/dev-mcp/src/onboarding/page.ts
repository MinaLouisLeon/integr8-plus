/**
 * The onboarding window's page (P47): one HTML document, one stylesheet and
 * one plain script, served by `window.ts`. No build step and no framework, so
 * the installed program carries it as text. The script draws only with
 * `textContent` and DOM calls, never `innerHTML`, so nothing the AI tool sends
 * can become markup. Its words come from the server (`strings`, from
 * `@integr8/i18n`'s `onboardingWindow`), in the window's language.
 */

export const PAGE_HTML = (token: string, language: 'en' | 'ar') => `<!doctype html>
<html lang="${language}" dir="${language === 'ar' ? 'rtl' : 'ltr'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Integr8</title>
<link rel="stylesheet" href="/page.css?k=${token}">
</head>
<body>
<div id="app" aria-live="polite"></div>
<script src="/page.js?k=${token}"></script>
</body>
</html>
`;

export const PAGE_STYLE = `
:root {
  color-scheme: light;
  --ink: #0f172a;
  --muted: #64748b;
  --line: #e2e8f0;
  --paper: #ffffff;
  --ground: #f1f5f9;
  --accent: #4f46e5;
  --accent-text: #ffffff;
  --shell: #0f172a;
  --shell-text: #ffffff;
  --shell-muted: #94a3b8;
  --shell-active: #1e293b;
  font-family: system-ui, "Segoe UI", "IBM Plex Sans Arabic", sans-serif;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--ground); color: var(--ink); font-size: 14px; }
header.top { display: flex; align-items: center; gap: 12px; padding: 10px 16px; background: var(--paper); border-block-end: 1px solid var(--line); }
header.top h1 { font-size: 16px; margin: 0; }
header.top .state { margin-inline-start: auto; color: var(--muted); font-size: 12px; }
header.top select { font: inherit; }
.badge { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: #fef3c7; color: #92400e; }
.badge.live { background: #fee2e2; color: #991b1b; font-weight: 700; }
.badge.demo { background: #ede9fe; color: #5b21b6; font-weight: 700; }
section.pane.go-live { border: 2px solid #b91c1c; }
.badge.test { background: #e0f2fe; color: #075985; }
ol.stages li.changed .status { color: #15803d; }
ol.stages li.closed { opacity: 0.55; }
main.columns { display: grid; grid-template-columns: 220px minmax(280px, 1fr) minmax(360px, 1.4fr); gap: 12px; padding: 12px; min-height: calc(100vh - 50px); }
section.pane { background: var(--paper); border: 1px solid var(--line); border-radius: 10px; padding: 12px; overflow: auto; }
section.pane > h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); margin: 0 0 10px; }
ol.stages { list-style: none; margin: 0; padding: 0; }
ol.stages li { display: flex; justify-content: space-between; gap: 8px; padding: 8px; border-radius: 8px; }
ol.stages li.current { background: #eef2ff; font-weight: 600; }
ol.stages li .status { font-size: 11px; color: var(--muted); }
ol.stages li.done .status { color: #15803d; }
.question p.text { font-size: 16px; line-height: 1.5; white-space: pre-wrap; }
.question label.choice { display: flex; gap: 8px; align-items: flex-start; padding: 8px; border: 1px solid var(--line); border-radius: 8px; margin-block-end: 6px; cursor: pointer; }
.question label.choice input { margin-block-start: 3px; }
.question label.choice .label { display: block; font-weight: 600; }
.question label.choice .swatch { display: inline-block; inline-size: 18px; block-size: 18px; border-radius: 5px; border: 1px solid var(--line); vertical-align: -4px; margin-inline-end: 6px; }
.question label.choice.picked { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
.question .own-colour { display: flex; gap: 8px; align-items: center; margin-block: 8px; }
.question .own-colour input[type=color] { inline-size: 44px; block-size: 30px; padding: 0; border: 1px solid var(--line); border-radius: 6px; background: none; cursor: pointer; }
.vars { inline-size: 100%; border-collapse: collapse; font-size: 13px; margin-block: 6px 10px; }
.vars th, .vars td { text-align: start; padding: 6px 8px; border-block-end: 1px solid var(--line); vertical-align: top; }
.vars code { font-family: ui-monospace, Consolas, monospace; overflow-wrap: anywhere; }
.vars button { margin-inline-start: 6px; font-size: 12px; padding: 2px 8px; }
.trying { margin: 0 0 8px; padding: 6px 10px; border-radius: 8px; background: var(--paper); border: 1px dashed var(--accent); font-size: 13px; }
.trying .swatch { display: inline-block; inline-size: 12px; block-size: 12px; border-radius: 3px; vertical-align: -1px; margin-inline-end: 6px; border: 1px solid var(--line); }
.question label.choice .description { display: block; margin-block-start: 2px; font-size: 13px; line-height: 1.45; color: var(--muted); white-space: pre-wrap; }
.question textarea { inline-size: 100%; min-block-size: 90px; font: inherit; padding: 8px; border: 1px solid var(--line); border-radius: 8px; }
button { font: inherit; padding: 8px 14px; border-radius: 8px; border: 1px solid var(--line); background: var(--paper); cursor: pointer; }
button.primary { background: var(--accent); color: var(--accent-text); border-color: var(--accent); }
.muted { color: var(--muted); }
.error { color: #b91c1c; }
nav.tabs { display: flex; gap: 4px; margin-block-end: 10px; flex-wrap: wrap; }
nav.tabs button[aria-selected="true"] { background: var(--ink); color: #fff; border-color: var(--ink); }
.frame { display: grid; grid-template-columns: 200px 1fr; border: 1px solid var(--line); border-radius: 10px; overflow: hidden; min-block-size: 420px; }
.frame aside { background: var(--shell); color: var(--shell-text); padding: 10px; }
.frame aside .brand { display: flex; align-items: center; gap: 8px; padding-block-end: 10px; border-block-end: 1px solid var(--shell-active); margin-block-end: 8px; }
.frame aside .brand img { max-block-size: 32px; max-inline-size: 120px; }
.frame aside .group { font-size: 10px; text-transform: uppercase; color: var(--shell-muted); margin: 10px 6px 4px; }
.frame aside .item { padding: 5px 8px; border-radius: 6px; font-size: 12px; }
.frame aside .item.active { background: var(--shell-active); border-inline-start: 3px solid var(--accent); }
.frame .content { background: var(--ground); padding: 16px; }
.frame .content .card { background: var(--paper); border-radius: 8px; padding: 14px; border-block-start: 3px solid var(--accent); }
ul.plain { list-style: none; padding: 0; margin: 0; }
ul.plain li { padding: 6px 0; border-block-end: 1px solid var(--line); display: flex; justify-content: space-between; gap: 8px; }
.tick { color: #15803d; }
.cross { color: #b45309; }
@media (max-width: 1000px) { main.columns { grid-template-columns: 1fr; } }
`;

export const PAGE_SCRIPT = `'use strict';
(function () {
  var key = new URLSearchParams(location.search).get('k') || '';
  var app = document.getElementById('app');
  var state = null;
  var link = 'connecting';
  var tab = 'app';
  var picked = [];
  var draft = '';
  var problem = '';
  var sentNote = false;
  // What is typed to confirm Go live, for the confirmation with this id.
  var typed = '';
  var typedFor = null;
  // A colour being tried on the preview before it is sent: { colour, palette }.
  var trial = null;
  var trialAsk = 0;

  function at(path) { return path + (path.indexOf('?') < 0 ? '?' : '&') + 'k=' + encodeURIComponent(key); }
  function el(tag, attrs, children) {
    // Words the AI tool sends may be in either language: each such element reads its own direction.
    var node = document.createElement(tag);
    if (attrs) { Object.keys(attrs).forEach(function (name) {
      var value = attrs[name];
      if (value === null || value === undefined || value === false) return;
      if (name === 'text') node.textContent = String(value);
      else if (name.slice(0, 2) === 'on') node.addEventListener(name.slice(2), value);
      else node.setAttribute(name, value === true ? '' : String(value));
    }); }
    (children || []).forEach(function (child) { if (child) node.appendChild(child); });
    return node;
  }
  // Colours go through the DOM, not a style attribute, which the page's CSP refuses.
  function swatch(colour) {
    var node = el('span', { class: 'swatch', 'aria-hidden': 'true' });
    if (colour) node.style.background = colour;
    return node;
  }
  function s(path, values) {
    var found = path.split('.').reduce(function (part, name) { return part && part[name]; }, state ? state.strings : null);
    var out = typeof found === 'string' ? found : path;
    Object.keys(values || {}).forEach(function (name) { out = out.split('{{' + name + '}}').join(values[name]); });
    return out;
  }
  function post(path, body) {
    return fetch(at(path), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (response) { return response.json().then(function (data) { if (!response.ok) throw new Error(data.error || String(response.status)); return data; }); });
  }
  function load() {
    return fetch(at('/state')).then(function (response) { return response.json(); }).then(function (next) {
      if (!state || !next.question || !state.question || state.question.id !== next.question.id) { picked = []; draft = ''; problem = ''; trial = null; }
      state = next; draw();
    }).catch(function (error) { problem = String(error.message || error); draw(); });
  }

  function colours() {
    var root = document.documentElement.style;
    var c = trial ? trial.palette : (state.colours || {});
    [['shell','--shell'],['shellText','--shell-text'],['shellMuted','--shell-muted'],['shellActive','--shell-active'],['accent','--accent'],['accentText','--accent-text']].forEach(function (pair) {
      if (c[pair[0]]) root.setProperty(pair[1], c[pair[0]]); else root.removeProperty(pair[1]);
    });
    document.documentElement.lang = state.language;
    document.documentElement.dir = state.direction;
  }

  // Tries a colour on the whole page and its preview, without drawing it again:
  // the native colour picker stays open while the person drags through colours.
  function tryColour(colour, palette) {
    trial = { colour: colour, palette: palette };
    colours();
    var note = document.getElementById('trying');
    if (note) { note.hidden = false; note.lastChild.textContent = s('preview.trying', { colour: colour }); note.firstChild.style.background = colour; }
  }
  function tryOwnColour(colour) {
    var ask = ++trialAsk;
    fetch(at('/colours?for=' + state.question.colour + '&colour=' + encodeURIComponent(colour)))
      .then(function (response) { return response.ok ? response.json() : null; })
      .then(function (palette) { if (palette && ask === trialAsk && state.question) tryColour(colour, palette); })
      .catch(function () { /* the preview keeps the last colour */ });
  }

  function stagesPane() {
    if (state.mode === 'edit' && state.areas) {
      // Editing after onboarding: the areas that can be changed, as the API allows them for this company.
      var areas = state.areas.map(function (area) {
        return el('li', { class: (area.status === 'now' ? 'current ' : '') + area.status, 'aria-current': area.status === 'now' ? 'step' : null }, [
          el('span', { text: s('stages.' + area.key) }),
          el('span', { class: 'status', text: s('areaStatus.' + (area.status === 'closed' && state.preview.phase === 'demo' ? 'atGoLive' : area.status)) })
        ]);
      });
      return el('section', { class: 'pane', 'aria-label': s('areasLabel') }, [el('h2', { text: s('areasLabel') }), el('ol', { class: 'stages' }, areas)]);
    }
    var items = Object.keys(state.stages).map(function (name, index) {
      var status = state.stages[name];
      return el('li', { class: (name === state.stage ? 'current ' : '') + status, 'aria-current': name === state.stage ? 'step' : null }, [
        el('span', { text: (index + 1) + '. ' + s('stages.' + name) }),
        el('span', { class: 'status', text: s('status.' + status) })
      ]);
    });
    return el('section', { class: 'pane', 'aria-label': s('stagesLabel') }, [el('h2', { text: s('stagesLabel') }), el('ol', { class: 'stages' }, items)]);
  }

  // Go live deletes and publishes: only the short name typed here confirms it.
  function goLivePane() {
    var g = state.goLive;
    if (typedFor !== g.id) { typedFor = g.id; typed = ''; problem = ''; }
    var body = [el('h2', { text: s('goLive.heading') }), el('p', { class: 'text', text: s(g.ending ? 'goLive.intro' : 'goLive.introNoDemo') })];
    if (g.ending) {
      var kinds = Object.keys(g.records);
      body.push(el('h3', { text: s('goLive.deletes') }));
      if (!kinds.length && !g.files) body.push(el('p', { class: 'muted', text: s('goLive.nothing') }));
      else body.push(el('ul', { class: 'plain' }, kinds.map(function (kind) { return el('li', {}, [el('span', { text: s('goLive.records.' + kind) }), el('span', { text: String(g.records[kind]) })]); })
        .concat(g.files ? [el('li', {}, [el('span', { text: s('goLive.files') }), el('span', { text: String(g.files) })])] : [])));
      body.push(el('p', { class: 'muted', text: s('goLive.more') }));
    }
    body.push(el('h3', { text: s('goLive.people') }));
    body.push(el('ul', { class: 'plain' }, g.people.map(function (person) { return el('li', {}, [el('span', { dir: 'auto', text: (person.name ? person.name + ' · ' : '') + person.email }), el('span', { class: 'muted', text: person.role })]); })));
    var button = el('button', { class: 'primary', type: 'button', disabled: typed.trim() !== state.slug, text: s(g.ending ? 'goLive.confirm' : 'goLive.confirmNoDemo'), onclick: function () { decide(false); } });
    var box = el('input', { type: 'text', dir: 'ltr', autocomplete: 'off', id: 'go-live-slug', oninput: function (event) { typed = event.target.value; button.disabled = typed.trim() !== state.slug; } });
    box.value = typed;
    body.push(el('p', {}, [el('label', { for: 'go-live-slug', text: s('goLive.typeSlug', { slug: state.slug }) + ' ' }), box]));
    if (problem) body.push(el('p', { class: 'error', role: 'alert', text: problem }));
    body.push(el('p', {}, [button, document.createTextNode(' '), el('button', { type: 'button', text: s('goLive.cancel'), onclick: function () { decide(true); } })]));
    body.push(el('p', { class: 'muted', text: s('goLive.onlyHere') }));
    function decide(cancel) {
      post('/go-live', { id: g.id, slug: typed, cancel: cancel }).then(function () { problem = ''; return load(); })
        .catch(function (error) { problem = String(error.message || error); draw(); });
    }
    return el('section', { class: 'pane question go-live' }, body);
  }

  function questionPane() {
    if (state.goLive) return goLivePane();
    var q = state.question;
    var body = [el('h2', { text: s('question.heading') })];
    if (!q) {
      body.push(el('p', { class: 'muted', text: sentNote && state.answered ? s('question.sent') : s('question.none') }));
      return el('section', { class: 'pane question' }, body);
    }
    body.push(el('p', { class: 'text', dir: 'auto', text: q.text }));
    q.choices.forEach(function (choice) {
      var input = el('input', { type: q.multiple ? 'checkbox' : 'radio', name: 'choice', value: choice.value, checked: picked.indexOf(choice.value) >= 0, onchange: function (event) {
        if (q.multiple) { picked = event.target.checked ? picked.concat([choice.value]) : picked.filter(function (v) { return v !== choice.value; }); }
        else { picked = [choice.value]; }
        // A colour choice is shown on the preview at once; nothing is sent until Send.
        if (q.colour && choice.palette) { draft = ''; trial = { colour: choice.colour, palette: choice.palette }; tab = 'app'; draw(); }
      } });
      // The description says what the choice does, so it is not picked on its title alone.
      var title = [];
      if (choice.colour) title.push(swatch(choice.colour));
      title.push(document.createTextNode(choice.label));
      var words = [el('span', { class: 'label', dir: 'auto' }, title)];
      if (choice.description) words.push(el('span', { class: 'description', dir: 'auto', text: choice.description }));
      body.push(el('label', { class: 'choice' + (picked.indexOf(choice.value) >= 0 ? ' picked' : '') }, [input, el('span', {}, words)]));
    });
    if (q.colour && q.allowText) {
      // A colour of the person's own: tried as they move through the picker, sent as #rrggbb.
      var own = el('input', { type: 'color', 'aria-label': s('question.ownColour'), value: /^#[0-9a-fA-F]{6}$/.test(draft) ? draft : (trial ? trial.colour : '#4f46e5'),
        oninput: function (event) { picked = []; draft = event.target.value; tryOwnColour(draft); },
        onchange: function () { tab = 'app'; draw(); } });
      body.push(el('div', { class: 'own-colour' }, [own, el('span', { text: s('question.ownColour') })]));
    } else if (q.allowText) {
      var area = el('textarea', { dir: 'auto', 'aria-label': s('question.answerLabel'), oninput: function (event) { draft = event.target.value; } });
      area.value = draft;
      body.push(area);
    }
    if (problem) body.push(el('p', { class: 'error', role: 'alert', text: problem }));
    body.push(el('p', {}, [el('button', { class: 'primary', type: 'button', text: s('question.send'), onclick: function () {
      post('/answer', { questionId: q.id, choices: picked, text: draft }).then(function () { sentNote = true; problem = ''; trial = null; return load(); })
        .catch(function (error) { problem = String(error.message || error); draw(); });
    } })]));
    body.push(el('p', { class: 'muted', text: s('question.orTerminal') }));
    return el('section', { class: 'pane question' }, body);
  }

  function frame() {
    var p = state.preview;
    var brand = [];
    if (p.hasLogo) brand.push(el('img', { src: at('/logo') + '&v=' + state.version, alt: p.companyName || '' }));
    else brand.push(el('span', { class: 'muted', text: s('preview.noLogo') }));
    if (!p.hasLogo || p.showCompanyName) brand.push(el('strong', { text: p.companyName || state.slug }));
    var side = [el('div', { class: 'brand' }, brand)];
    state.menu.forEach(function (group) {
      side.push(el('div', { class: 'group', text: group.label }));
      group.sections.forEach(function (section) {
        side.push(el('div', { class: 'item' + (section.key === 'dashboard' ? ' active' : ''), text: section.label }));
      });
    });
    var trying = el('p', { id: 'trying', class: 'trying', role: 'status', hidden: !trial }, [
      swatch(trial ? trial.colour : null),
      el('span', { text: trial ? s('preview.trying', { colour: trial.colour }) : '' })
    ]);
    return el('div', {}, [
      el('p', { class: 'muted', text: s('preview.note') }),
      trying,
      el('div', { class: 'frame' }, [
        el('aside', {}, side),
        el('div', { class: 'content' }, [el('div', { class: 'card' }, [el('h3', { text: s('preview.dashboard') }), el('p', { class: 'muted', text: s('preview.dashboardBody') })])])
      ]),
      p.settings.length ? el('h3', { text: s('preview.settingsHeading') }) : null,
      p.settings.length ? el('ul', { class: 'plain' }, p.settings.map(function (row) { return el('li', {}, [el('span', { text: row.label }), el('span', { text: row.value })]); })) : null
    ]);
  }
  function formsTab() {
    var p = state.preview;
    var parts = [];
    if (p.formsPreviewUrl) parts.push(el('p', {}, [el('a', { href: p.formsPreviewUrl, target: '_blank', rel: 'noopener noreferrer', text: s('preview.openFormsPreview') })]));
    if (!p.forms.length) parts.push(el('p', { class: 'muted', text: s('preview.formsNone') }));
    else parts.push(el('ul', { class: 'plain' }, p.forms.map(function (form) { return el('li', {}, [el('span', { text: form.title }), el('span', { class: 'muted', text: (form.monthly ? s('preview.formMonthly') + ' · ' : '') + form.status })]); })));
    return el('div', {}, parts);
  }
  function peopleTab() {
    var p = state.preview;
    return el('div', {}, [
      el('h3', { text: s('preview.rolesHeading') }),
      p.roles.length ? el('ul', { class: 'plain' }, p.roles.map(function (role) { return el('li', {}, [el('span', { text: role.name }), el('span', { class: 'muted', text: role.description || '' })]); })) : el('p', { class: 'muted', text: s('preview.rolesNone') }),
      el('h3', { text: s(p.phase === 'live' || p.phase === 'reopened' || p.phase === 'demo' ? 'preview.peopleHeadingLive' : 'preview.peopleHeading') }),
      // A live company's people are never read here: only how many hold each role.
      !p.people.length && p.roleCounts && (p.phase === 'live' || p.phase === 'reopened' || p.phase === 'demo')
        ? el('div', {}, [
            el('ul', { class: 'plain' }, Object.keys(p.roleCounts).map(function (role) { return el('li', {}, [el('span', { text: role }), el('span', { class: 'muted', text: String(p.roleCounts[role]) })]); })),
            el('p', { class: 'muted', text: s('preview.peopleLive') })
          ])
        : p.people.length ? el('ul', { class: 'plain' }, p.people.map(function (person) { return el('li', {}, [el('span', { text: (person.name ? person.name + ' · ' : '') + person.email }), el('span', { class: 'muted', text: person.role })]); })) : el('p', { class: 'muted', text: s('preview.peopleNone') })
    ]);
  }
  function copyButton(value) {
    var button = el('button', { type: 'button', text: s('preview.copy'), onclick: function () {
      navigator.clipboard.writeText(value).then(function () { button.textContent = s('preview.copied'); });
    } });
    return button;
  }
  // The website's host settings. A secret's value is never here: only the file
  // on this computer the person copies it from (the server refuses anything else).
  function websiteTab() {
    var w = state.preview.website;
    if (!w) return el('p', { class: 'muted', text: s('preview.websiteNone') });
    var parts = [];
    if (w.repoPath) parts.push(el('p', {}, [el('strong', { text: s('preview.websiteRepo') + ' ' }), el('code', { dir: 'ltr', text: w.repoPath })]));
    if (w.host) parts.push(el('p', {}, [el('strong', { text: s('preview.websiteHost') + ' ' }), el('span', { dir: 'auto', text: w.host })]));
    if (w.variables.length) {
      parts.push(el('h3', { text: s('preview.websiteVariables') }));
      parts.push(el('table', { class: 'vars' }, [
        el('thead', {}, [el('tr', {}, [el('th', { text: s('preview.websiteName') }), el('th', { text: s('preview.websiteValue') })])]),
        el('tbody', {}, w.variables.map(function (variable) {
          var value = variable.value !== undefined
            ? [el('code', { dir: 'ltr', text: variable.value }), copyButton(variable.value)]
            : [el('span', { text: s('preview.websiteCopyFrom', { name: variable.name }) + ' ' }), el('code', { dir: 'ltr', text: variable.copyFrom })];
          return el('tr', {}, [el('td', {}, [el('code', { dir: 'ltr', text: variable.name }), copyButton(variable.name)]), el('td', {}, value)]);
        }))
      ]));
      parts.push(el('p', { class: 'muted', text: s('preview.websiteSecretNote') }));
    }
    if (w.steps.length) {
      parts.push(el('h3', { text: s('preview.websiteSteps') }));
      parts.push(el('ol', {}, w.steps.map(function (step) { return el('li', { dir: 'auto', text: step }); })));
    }
    return el('div', {}, parts);
  }
  function checklistTab() {
    var items = state.preview.checklist;
    if (!items.length) return el('p', { class: 'muted', text: s('preview.checklistNone') });
    return el('ul', { class: 'plain' }, items.map(function (item) {
      return el('li', {}, [el('span', { text: item.text }), el('span', { class: item.done ? 'tick' : 'cross', text: item.done ? s('preview.done') : s('preview.missing') })]);
    }));
  }
  function previewPane() {
    var tabs = ['app', 'forms', 'people', 'website', 'checklist'];
    var nav = el('nav', { class: 'tabs', role: 'tablist' }, tabs.map(function (name) {
      return el('button', { type: 'button', role: 'tab', 'aria-selected': name === tab ? 'true' : 'false', text: s('preview.tabs.' + name), onclick: function () { tab = name; draw(); } });
    }));
    var body = tab === 'forms' ? formsTab() : tab === 'people' ? peopleTab() : tab === 'checklist' ? checklistTab() : tab === 'website' ? websiteTab() : frame();
    return el('section', { class: 'pane', 'aria-label': s('preview.heading') }, [el('h2', { text: s('preview.heading') }), nav, body]);
  }

  function draw() {
    // A new confirmation takes the focus, so it is in view on a narrow window;
    // drawing again must not take it from somebody typing.
    var focused = document.activeElement && document.activeElement.id === 'go-live-slug';
    var toSlug = state && state.goLive && (focused || typedFor !== state.goLive.id);
    app.textContent = '';
    if (!state) { app.appendChild(el('p', { class: problem ? 'error' : 'muted', text: problem || 'Connecting…' })); return; }
    colours();
    var select = el('select', { 'aria-label': s('language'), onchange: function (event) { post('/language', { language: event.target.value }).then(load); } }, [
      el('option', { value: 'en', text: 'English', selected: state.language === 'en' }),
      el('option', { value: 'ar', text: 'العربية', selected: state.language === 'ar' })
    ]);
    app.appendChild(el('header', { class: 'top' }, [
      el('h1', { text: s(state.mode === 'edit' ? 'editTitle' : 'title') + ' · ' + (state.preview.companyName || state.slug) }),
      el('span', { class: 'badge ' + (state.preview.phase || 'setup'), text: s('phase.' + (state.preview.phase || 'setup')) }),
      select,
      el('span', { class: 'state', text: link === 'live' ? s('live') : link === 'closed' ? s('disconnected') : s('connecting') })
    ]));
    app.appendChild(el('main', { class: 'columns' }, [stagesPane(), questionPane(), previewPane()]));
    if (toSlug) document.getElementById('go-live-slug').focus();
  }

  var events = new EventSource(at('/events'));
  events.addEventListener('open', function () { link = 'live'; draw(); });
  events.addEventListener('state', function () { link = 'live'; load(); });
  events.addEventListener('closed', function () { link = 'closed'; events.close(); draw(); });
  events.addEventListener('error', function () { if (link !== 'closed') { link = 'connecting'; draw(); } });
  load();
})();
`;
