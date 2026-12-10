/* global document, window, navigator, setTimeout, Event */
/* Integr8 Plus: setting up a company with the developer MCP server. Behaviour.
   Tick boxes are remembered in this browser only (per company, by the name in
   the box at the top), progress is counted per stage and overall, the search
   hides steps that do not match, and the copy buttons copy a prompt or a
   command. Everything works without storage: then nothing is remembered. */

(function () {
  'use strict';

  var PREFIX = 'integr8-mcp-company-setup:';
  var companyInput = document.getElementById('company');
  var search = document.getElementById('search');
  var steps = Array.prototype.slice.call(document.querySelectorAll('.step'));
  var stages = Array.prototype.slice.call(document.querySelectorAll('.stage'));
  var emptyNote = document.getElementById('empty-search');

  function storageKey() {
    var name = (companyInput && companyInput.value.trim().toLowerCase()) || 'default';
    return PREFIX + name;
  }

  function read(key) {
    try {
      return window.localStorage.getItem(key);
    } catch (_error) {
      return null;
    }
  }

  function write(key, value) {
    try {
      if (value === null) {
        window.localStorage.removeItem(key);
      } else {
        window.localStorage.setItem(key, value);
      }
    } catch (_error) {
      /* Private window or storage switched off: nothing is remembered. */
    }
  }

  function loadTicks() {
    var saved = {};
    try {
      saved = JSON.parse(read(storageKey()) || '{}') || {};
    } catch (_error) {
      saved = {};
    }
    steps.forEach(function (step) {
      var box = step.querySelector('.check');
      box.checked = saved[box.id] === true;
      step.classList.toggle('checked', box.checked);
    });
    update();
  }

  function saveTicks() {
    var ticked = {};
    steps.forEach(function (step) {
      var box = step.querySelector('.check');
      if (box.checked) {
        ticked[box.id] = true;
      }
    });
    write(storageKey(), Object.keys(ticked).length === 0 ? null : JSON.stringify(ticked));
  }

  function update() {
    var total = 0;
    var done = 0;
    stages.forEach(function (stage) {
      var boxes = stage.querySelectorAll('.check');
      var ticked = stage.querySelectorAll('.check:checked').length;
      total += boxes.length;
      done += ticked;
      var bar = stage.querySelector('.stage-bar > i');
      if (bar) {
        bar.style.width = boxes.length === 0 ? '0' : (100 * ticked) / boxes.length + '%';
      }
      var counter = stage.querySelector('.stage-count');
      if (counter) {
        counter.textContent = ticked + ' / ' + boxes.length;
      }
      var complete = boxes.length > 0 && ticked === boxes.length;
      stage.classList.toggle('complete', complete);
      var link = document.querySelector('.toc a[href="#' + stage.id + '"]');
      if (link) {
        link.classList.toggle('done', complete);
        var n = link.querySelector('.n');
        if (n) {
          n.textContent = ticked + '/' + boxes.length;
        }
      }
    });
    document.getElementById('overall-bar').style.width =
      total === 0 ? '0' : (100 * done) / total + '%';
    document.getElementById('overall-count').textContent = done + ' of ' + total + ' steps';
  }

  steps.forEach(function (step) {
    var box = step.querySelector('.check');
    box.addEventListener('change', function () {
      step.classList.toggle('checked', box.checked);
      saveTicks();
      update();
    });
    var title = step.querySelector('.title');
    if (title) {
      title.addEventListener('click', function () {
        box.checked = !box.checked;
        box.dispatchEvent(new Event('change'));
      });
    }
  });

  stages.forEach(function (stage) {
    var clear = stage.querySelector('[data-clear-stage]');
    if (clear) {
      clear.addEventListener('click', function () {
        stage.querySelectorAll('.check').forEach(function (box) {
          box.checked = false;
          box.closest('.step').classList.remove('checked');
        });
        saveTicks();
        update();
      });
    }
  });

  document.getElementById('clear-all').addEventListener('click', function () {
    if (!window.confirm || window.confirm('Clear every tick for this company?')) {
      steps.forEach(function (step) {
        step.querySelector('.check').checked = false;
        step.classList.remove('checked');
      });
      saveTicks();
      update();
    }
  });

  document.getElementById('open-all').addEventListener('click', function () {
    var details = document.querySelectorAll('details.more');
    var anyClosed = Array.prototype.some.call(details, function (d) {
      return !d.open;
    });
    details.forEach(function (d) {
      d.open = anyClosed;
    });
    this.textContent = anyClosed ? 'Close details' : 'Open details';
  });

  if (companyInput) {
    companyInput.value = read(PREFIX + 'last-company') || '';
    companyInput.addEventListener('change', function () {
      write(PREFIX + 'last-company', companyInput.value.trim() || null);
      loadTicks();
    });
  }

  /* Search: hide the steps that do not mention every word typed. */
  search.addEventListener('input', function () {
    var words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    var shown = 0;
    steps.forEach(function (step) {
      var text = step.textContent.toLowerCase();
      var match = words.every(function (word) {
        return text.indexOf(word) !== -1;
      });
      step.hidden = !match;
      if (match) {
        shown += 1;
      }
      if (match && words.length > 0) {
        step.querySelectorAll('details.more').forEach(function (d) {
          d.open = true;
        });
      }
    });
    stages.forEach(function (stage) {
      var visible = stage.querySelectorAll('.step:not([hidden])').length;
      stage.hidden = words.length > 0 && visible === 0;
    });
    emptyNote.hidden = shown > 0;
  });

  /* Copy buttons on every prompt and command. */
  document.querySelectorAll('.prompt, pre.cmd').forEach(function (block) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'copy';
    button.textContent = 'Copy';
    button.addEventListener('click', function () {
      var clone = block.cloneNode(true);
      var own = clone.querySelector('.copy');
      if (own) {
        own.parentNode.removeChild(own);
      }
      var text = clone.textContent;
      var done = function () {
        button.textContent = 'Copied';
        setTimeout(function () {
          button.textContent = 'Copy';
        }, 1400);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text.trim()).then(done, function () {
          button.textContent = 'Select and copy';
        });
      } else {
        button.textContent = 'Select and copy';
      }
    });
    block.appendChild(button);
  });

  loadTicks();
})();
