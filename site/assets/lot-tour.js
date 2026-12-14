// Silent, illustrative walkthrough. The player never connects to a dealer workspace.
(() => {
  const home = document.querySelector('.reel-home');
  const reel = home.querySelector('.reel');
  const dialog = document.querySelector('.reel-dialog');
  const stage = reel.querySelector('.stage');
  const pointer = stage.querySelector('.demo-pointer');
  const play = reel.querySelector('.play');
  const expand = reel.querySelector('.expand');
  const clock = reel.querySelector('.reel-time');
  const chapters = [...reel.querySelectorAll('.chapters button')];
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const prompt = stage.querySelector('#demo-prompt');
  const message = prompt.textContent;
  let duration = 0;
  const scenes = [...stage.querySelectorAll('.scene')].map(node => {
    const start = duration;
    duration += Number(node.dataset.duration);
    return {node, start, end: duration, story: node.querySelector('.story'), screen: node.querySelector('.screen'),
      taps: [...node.querySelectorAll('[data-tap]')],
      layers: [...node.querySelectorAll('[data-in],[data-out]')]};
  });

  // These are the two 6.90% finance grids from shared/desking, before tax and fees.
  const pencil = stage.querySelector('.pencil');
  const cells = [...pencil.querySelectorAll('[data-next]')];
  const firstGrid = cells.map(cell => cell.textContent);
  const nextGrid = cells.map(cell => cell.dataset.next);
  function showGrid(changed) {
    if (pencil.classList.contains('changed') === changed) return;
    pencil.classList.toggle('changed', changed);
    const values = changed ? nextGrid : firstGrid;
    cells.forEach((cell, i) => { cell.textContent = values[i]; });
    pencil.querySelector('.payment strong').textContent = pencil.querySelector('.selected').textContent;
  }

  // Every visual derives from one playhead. Pausing, resizing or skipping cannot
  // leave a pending typing timer, an old payment or a click in the next scene.
  const gross = stage.querySelector('.gross strong');
  const finalGross = Number(gross.textContent.replace(/[^0-9]/g, ''));
  const bands = [...stage.querySelectorAll('.age-bands > div')];
  const counts = bands.map(band => Number(band.querySelector('b').textContent));
  const peak = Math.max(...counts);
  const clamp = x => Math.min(1, Math.max(0, x));
  const ease = x => clamp(x) ** 2 * (3 - 2 * clamp(x));
  function aim(t, taps) {
    const target = taps.find(el => t >= el.dataset.tap - 1.25 && t < +el.dataset.tap + .63);
    if (!target) { pointer.style.opacity = 0; return; }
    const dt = t - target.dataset.tap;
    const box = target.getBoundingClientRect();
    const area = stage.getBoundingClientRect();
    const remaining = 1 - ease((dt + 1.25) / 1.05);
    const x = box.left - area.left + box.width * .74 - area.width * .1 * remaining;
    const y = box.top - area.top + box.height * .62 + area.height * .08 * Math.sin(remaining * Math.PI);
    pointer.style.opacity = Math.min(ease((dt + 1.25) * 4), ease((.6 - dt) * 3));
    pointer.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + (.79 + .21 * ease(Math.abs(dt) * 6)) + ')';
    pointer.style.setProperty('--ring', clamp(dt / .48));
  }

  let position = 0;
  let index = -1;
  function render() {
    const active = scenes.findLastIndex(scene => scene.start <= position);
    const scene = scenes[active];
    if (index !== active) {
      index = active;
      scenes.forEach(({node}, i) => {
        node.hidden = i !== active;
        if (i === active) chapters[i].setAttribute('aria-current', 'step');
        else chapters[i].removeAttribute('aria-current');
        chapters[i].style.setProperty('--fraction', i < active ? 1 : 0);
      });
    }
    const t = position - scene.start;
    const left = scene.end - position;
    const enter = active ? ease(t / .44) : 1;
    const exit = active === scenes.length - 1 ? 0 : ease(1 - left / .3);
    // Keep the window in place as the job moves from one person to the next.
    scene.story.style.opacity = enter - exit;
    scene.story.style.translate = '0 ' + (1.35 * (1 - enter - exit)) + 'em';
    const workspace = scene.screen.querySelector('.workspace');
    workspace.style.opacity = enter - exit;
    workspace.style.transform = 'translateX(' + (2.6 * (1 - enter - exit)) + '%)';
    scene.layers.forEach(layer => {
      const appear = layer.dataset.in ? ease((t - layer.dataset.in) / .38) : 1;
      const hide = layer.dataset.out ? ease(1 + (t - layer.dataset.out) / .22) : 0;
      layer.style.opacity = appear * (1 - hide);
      layer.style.transform = 'translateY(' + (1 - appear - hide * .45) + 'em)';
    });
    if (active === 0) {
      workspace.style.setProperty('--dock', ease((t - 1.8) / .64));
      workspace.style.setProperty('--scan', ease((t - 2.38) / .96));
    }
    if (active === 1) {
      scene.screen.style.setProperty('--chat', ease((t - 2.54) / .39));
      const typed = message.slice(0, Math.floor(message.length * clamp((t - 2.8) / 1.75)));
      if (prompt.textContent !== typed) prompt.textContent = typed;
    }
    if (active === 2) {
      showGrid(t >= 4.26);
      const down = pencil.querySelector('.down');
      const amount = t < 3.59 ? firstGrid[0] : t >= 4.26 ? nextGrid[0]
        : nextGrid[0].replace(',', '').slice(0, 1 + Math.floor((t - 3.59) * 6));
      if (down.textContent !== amount) down.textContent = amount;
      down.style.borderColor = t >= 3.4 && t < 4.45 ? '#c24e00' : '';
      pencil.querySelector('.payment').style.transform = 'scale(' + (1 + .09 * Math.sin(Math.PI * clamp((t - 4.26) / .77))) + ')';
    }
    if (active === 3) {
      const value = '$' + Math.round(finalGross * ease((t - 4) / 1.06)).toLocaleString('en-US');
      if (gross.textContent !== value) gross.textContent = value;
    }
    if (active === 4) {
      bands.forEach((band, i) => {
        const rise = ease((t - .42 - .14 * i) / .8);
        band.style.setProperty('--level', (100 * counts[i] / peak * rise) + '%');
      });
    }
    const dots = scene.node.querySelector('.working span');
    if (dots) {
      const next = '.'.repeat(1 + Math.floor(t * 5) % 3);
      if (dots.textContent !== next) dots.textContent = next;
    }
    aim(t, scene.taps);
    chapters[active].style.setProperty('--fraction', t / (scene.end - scene.start));
    const time = '0:' + String(Math.floor(position)).padStart(2, '0') + ' / 0:' + duration;
    if (clock.textContent !== time) clock.textContent = time;
  }

  let playing = !motion.matches;
  let visible = false;
  let frame;
  let last;
  function tick(now) {
    if (last != null) position = Math.min(duration, position + (now - last) / 1000);
    last = now;
    render();
    if (position >= duration) {
      playing = false;
      sync();
    } else frame = requestAnimationFrame(tick);
  }
  function sync() {
    cancelAnimationFrame(frame);
    last = null;
    play.classList.toggle('playing', playing);
    play.setAttribute('aria-label', playing ? 'Pause demo' : position === duration ? 'Replay demo' : 'Play demo');
    if (playing && (visible || dialog.open) && !document.hidden) frame = requestAnimationFrame(tick);
  }
  play.addEventListener('click', () => {
    if (position === duration) position = 0;
    playing = !playing;
    sync();
  });
  chapters.forEach((button, i) => button.addEventListener('click', () => {
    // With reduced motion each chapter opens directly on its result until Play.
    playing = !motion.matches;
    position = playing ? scenes[i].start + .44 : scenes[i].end - .8;
    render();
    sync();
  }));

  expand.addEventListener('click', () => {
    if (dialog.open) return dialog.close();
    home.style.height = home.offsetHeight + 'px';
    dialog.append(reel);
    expand.setAttribute('aria-label', 'Close enlarged demo');
    dialog.showModal();
    expand.focus({preventScroll:true});
    sync();
  });
  dialog.addEventListener('close', () => {
    home.append(reel);
    home.style.height = '';
    expand.setAttribute('aria-label', 'Enlarge demo');
    expand.focus({preventScroll:true});
    sync();
  });
  dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });
  motion.addEventListener('change', () => { if (motion.matches) { playing = false; sync(); } });
  document.addEventListener('visibilitychange', sync);
  new ResizeObserver(render).observe(stage);
  new IntersectionObserver(([entry]) => {
    visible = entry.intersectionRatio >= .25;
    sync();
  }, {threshold:.25}).observe(reel);
  reel.querySelector('.reel-controls').hidden = false;
  render();
  sync();
})();
