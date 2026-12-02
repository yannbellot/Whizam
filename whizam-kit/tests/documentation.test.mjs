import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { collect, safe, ensureNotFoundSkipTarget } from '../scripts/documentation.mjs'
import { sourceHash } from '../scripts/documentation-languages.mjs'
import { tomlNavigation } from '../scripts/documentation-navigation.mjs'
test('404 skip links reach one focusable content heading without changing localized text', () => {
  for (const label of ['Aller au contenu', 'Skip to content']) {
    const html = `<a href="#__skip">${label}</a><main><h1>404 - Not found</h1></main>`
    const rendered = ensureNotFoundSkipTarget(html)
    assert.match(rendered, /<h1 id="__skip" tabindex="-1">404 - Not found<\/h1>/)
    assert.ok(rendered.includes(`>${label}</a>`))
    assert.equal(ensureNotFoundSkipTarget(rendered), rendered)
  }
})
test('a changed 404 theme cannot publish a missing or ambiguous skip target', () => {
  assert.throws(() => ensureNotFoundSkipTarget('<h1>404</h1>'), /skip link missing/)
  for (const content of ['', '<h1>404</h1><h1>Other</h1>', '<div id="__skip"></div>'])
    assert.throws(
      () => ensureNotFoundSkipTarget(`<a href="#__skip">Skip</a>${content}`),
      /Unexpected 404 content target/,
    )
})
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docs-fixture-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  await fs.mkdir(path.join(root, 'config/documentation'), { recursive: true })
  await fs.mkdir(path.join(root, 'docs'))
  await fs.writeFile(path.join(root, 'zensical.toml'), '[project]\nsite_name="Test"')
  await fs.writeFile(
    path.join(root, 'config/documentation/catalog.json'),
    JSON.stringify({ archives: { 'docs/old.md': 'History' }, image: 'pinned' }),
  )
  await fs.writeFile(
    path.join(root, 'README.md'),
    '# Accueil\n[Guide](docs/guide.md#usage)\n[Archive](docs/old.md)',
  )
  await fs.writeFile(path.join(root, 'docs/guide.md'), '# Usage\nDocumentation fictive')
  await fs.writeFile(path.join(root, 'docs/old.md'), 'SECRET_HISTORY_SENTINEL')
  return root
}
test('preparation renders active sources and excludes archives, parent and private files', async (t) => {
  const r = await fixture(t)
  await fs.writeFile(path.join(r, '.env.local'), 'PRIVATE_SENTINEL')
  const s = await collect(r)
  assert.ok(s.outputs.has('index.md'))
  assert.ok(!s.outputs.has('docs/old.md'))
  const all = [...s.outputs.values()].join('')
  assert.ok(!all.includes('SECRET_HISTORY_SENTINEL'))
  assert.ok(!all.includes('PRIVATE_SENTINEL'))
  assert.match(s.outputs.get('index.md').toString(), /#source-usage/)
  assert.equal(s.classification.length, 3)
})
test('new, renamed and removed documents are tracked deterministically', async (t) => {
  const r = await fixture(t),
    a = await collect(r)
  assert.equal((await collect(r)).digest, a.digest)
  await fs.writeFile(path.join(r, 'docs/new.md'), 'New')
  assert.ok((await collect(r)).outputs.has('docs/new.md'))
  await fs.rename(path.join(r, 'docs/new.md'), path.join(r, 'docs/renamed.md'))
  assert.ok(!(await collect(r)).outputs.has('docs/new.md'))
  await fs.rm(path.join(r, 'docs/renamed.md'))
  assert.equal((await collect(r)).digest, a.digest)
})
test('private and escaping links are refused, including symlinks', async (t) => {
  const r = await fixture(t)
  for (const link of ['../outside.md', '.env.local']) {
    await fs.writeFile(path.join(r, 'README.md'), `[bad](${link})`)
    await assert.rejects(collect(r), /Unsafe/)
  }
  await fs.symlink('/etc/passwd', path.join(r, 'docs/leak.md'))
  await assert.rejects(safe(r, 'docs/leak.md'), /symlink/)
})
test('missing links and invalid anchors are explicit diagnostics', async (t) => {
  const r = await fixture(t)
  await fs.writeFile(
    path.join(r, 'README.md'),
    '[bad](docs/guide.md#absent)\n[missing](docs/missing.md)',
  )
  const s = await collect(r)
  assert.equal(s.diagnostics.length, 2)
  assert.ok(!s.outputs.get('index.md').toString().includes('#absent'))
})

test('two sources cannot silently share a route', async (t) => {
  const r = await fixture(t)
  await fs.writeFile(path.join(r, 'index.md'), 'Collision')
  await assert.rejects(collect(r), /route collision/)
})

test('fenced examples remain literal Markdown source', async (t) => {
  const r = await fixture(t)
  await fs.writeFile(path.join(r, 'docs/code.md'), '# Guide\n```bash\n# Shell comment\n```')
  const s = await collect(r)
  assert.ok(s.outputs.get('docs/code.md').toString().includes('```bash\n# Shell comment\n```'))
})

test('an empty portal keeps a blank entry and still publishes new documents by default', async (t) => {
  const r = await fixture(t)
  const catalogPath = path.join(r, 'config/documentation/catalog.json')
  const catalog = JSON.parse(await fs.readFile(catalogPath, 'utf8'))
  catalog.archives['README.md'] = 'Internal starter resource'
  catalog.archives['docs/guide.md'] = 'Internal starter resource'
  await fs.writeFile(catalogPath, JSON.stringify(catalog))
  const empty = await collect(r)
  assert.equal(empty.pages.size, 0)
  assert.deepEqual([...empty.outputs.keys()], ['index.md'])
  assert.equal(empty.outputs.get('index.md').length, 0)
  await fs.writeFile(path.join(r, 'docs/project.md'), '# Projet utilisateur')
  const active = await collect(r)
  assert.ok(active.pages.has('docs/project.md'))
  assert.equal(active.outputs.get('index.md').length, 0)
  assert.ok(!active.pages.has('README.md'))
})

test('docs publication includes existing references on first collection with a useful home', async (t) => {
  const r = await fixture(t)
  const config = path.join(r, 'config/documentation/catalog.json')
  const catalog = JSON.parse(await fs.readFile(config, 'utf8'))
  catalog.publishDocs = true
  catalog.archives['README.md'] = 'Internal resource'
  await fs.writeFile(config, JSON.stringify(catalog))
  const state = await collect(r)
  assert.ok(state.pages.has('docs/old.md'))
  assert.ok(state.pages.has('docs/guide.md'))
  assert.ok(!state.pages.has('README.md'))
  assert.match(state.outputs.get('index.md').toString(), /Documentation du kit/)
  assert.doesNotMatch(state.outputs.get('docs/old.md').toString(), /Référence fournie avec le kit/)
  assert.equal((await collect(r)).digest, state.digest)
})

test('published historical docs never fetch parent, private or unsupported references', async (t) => {
  const r = await fixture(t)
  const config = path.join(r, 'config/documentation/catalog.json')
  const catalog = JSON.parse(await fs.readFile(config, 'utf8'))
  catalog.publishDocs = true
  catalog.archives['docs/reviews/old.md'] = 'History'
  await fs.writeFile(config, JSON.stringify(catalog))
  await fs.mkdir(path.join(r, 'docs/reviews'))
  await fs.writeFile(path.join(r, '.env.local'), 'PRIVATE_DO_NOT_PUBLISH')
  await fs.writeFile(path.join(r, 'unsupported.exe'), 'UNSUPPORTED_DO_NOT_PUBLISH')
  await fs.writeFile(
    path.join(r, 'docs/reviews/old.md'),
    '# Rapport\n[parent](../../../outside.md)\n[private](../../.env.local)\n[unsupported](../../unsupported.exe)',
  )
  const state = await collect(r)
  const rendered = state.outputs.get('docs/reviews/old.md').toString()
  assert.doesNotMatch(rendered, /Référence fournie avec le kit/)
  assert.equal(state.diagnostics.length, 3)
  assert.ok(!rendered.includes(']('))
  const all = [...state.outputs.values()].join('')
  assert.ok(!all.includes('PRIVATE_DO_NOT_PUBLISH'))
  assert.ok(!all.includes('UNSUPPORTED_DO_NOT_PUBLISH'))
  await fs.writeFile(path.join(r, 'docs/new.md'), '[private](../.env.local)')
  await assert.rejects(collect(r), /Unsafe/)
})

async function organized(t) {
  const root = await fixture(t)
  const file = path.join(root, 'config/documentation/catalog.json')
  const catalog = JSON.parse(await fs.readFile(file, 'utf8'))
  catalog.publishDocs = true
  catalog.organization = {
    version: 1,
    stages: [],
    documents: {
      'README.md': { kind: 'history' },
      'docs/old.md': { kind: 'history' },
      'docs/guide.md': {
        kind: 'guide',
        section: ['Documentation technique', 'Architecture et données'],
      },
    },
  }
  const save = () => fs.writeFile(file, JSON.stringify(catalog))
  await save()
  return { root, catalog, save }
}
test('organized portal excludes historical pages and linked downloads while retaining current guides', async (t) => {
  const { root, catalog, save } = await organized(t)
  catalog.archives['docs/guide.md'] = 'Legacy label on a current guide'
  await save()
  await fs.writeFile(path.join(root, 'docs/guide.md'), '# Guide actif\n[Ancien](old.md)')
  const state = await collect(root)
  assert.ok(state.pages.has('docs/guide.md'))
  assert.ok(!state.pages.has('docs/old.md'))
  assert.ok(![...state.outputs.values()].join('').includes('SECRET_HISTORY_SENTINEL'))
  assert.match(state.outputs.get('docs/guide.md').toString(), /Ancien \(document non publié\)/)
  assert.ok(!JSON.stringify(state.nav).includes('Historique du kit'))
  assert.match(state.outputs.get('_portal/steps.md').toString(), /Aucune étape définie/)
})
test('project tracking has explicit labels and order without changing its canonical sources', async (t) => {
  const { root, catalog, save } = await organized(t)
  await fs.writeFile(path.join(root, 'ROADMAP.md'), '# Roadmap du projet\nNon initialisé')
  await fs.writeFile(
    path.join(root, 'docs/project-state.md'),
    '# État courant du projet\nNon initialisé',
  )
  catalog.archives['ROADMAP.md'] = 'Former exclusion'
  await save()
  const state = await collect(root)
  const nav = JSON.stringify(state.nav)
  assert.ok(state.pages.has('ROADMAP.md'))
  assert.ok(nav.indexOf('État courant') < nav.indexOf('Roadmap'))
  assert.ok(nav.indexOf('Roadmap') < nav.indexOf('Étapes du projet'))
  assert.match(
    state.outputs.get('index.md').toString(),
    /\[Suivi de projet\]\(docs\/project-state.md\)/,
  )
  assert.equal(
    await fs.readFile(path.join(root, 'ROADMAP.md'), 'utf8'),
    '# Roadmap du projet\nNon initialisé',
  )
})
test('public preparation excludes project progress in both languages before generating search inputs', async (t) => {
  const { root, catalog, save } = await organized(t)
  catalog.organization.stages = [{ id: 'release', title: 'STAGE_SENTINEL' }]
  catalog.organization.documents['docs/section.md'] = {
    kind: 'guide',
    section: ['Suivi de projet'],
  }
  catalog.organization.documents['docs/decisions/technical.md'] = {
    kind: 'guide',
    section: ['Documentation technique', 'Architecture et données'],
  }
  await save()
  await fs.mkdir(path.join(root, 'docs/decisions'))
  await fs.mkdir(path.join(root, 'docs/work-items'))
  await fs.mkdir(path.join(root, 'translations/fr/docs'), { recursive: true })
  await fs.mkdir(path.join(root, 'translations/en/docs'), { recursive: true })
  const guide =
    '# Guide\n[État](project-state.md)\n[Preuve](work-items/proof.json)\n[Source](../translations/fr/docs/section.md)'
  for (const [file, contents] of [
    ['ROADMAP.md', '# Roadmap\nROADMAP_SENTINEL'],
    ['docs/project-state.md', '# État courant\nSTATE_SENTINEL'],
    ['docs/section.md', '# Suivi\nSECTION_SENTINEL'],
    ['docs/work-items/new.md', '# À classer\nITEM_SENTINEL'],
    ['docs/work-items/proof.json', 'PROOF_SENTINEL'],
    ['translations/fr/docs/section.md', '# Suivi\nTRANSLATION_SENTINEL'],
    ['docs/decisions/technical.md', '# Décision technique'],
    ['docs/guide.md', guide],
    [
      'translations/en/docs/guide.md',
      '# Guide\n[Status](project-state.md)\n[Evidence](work-items/proof.json)\n[Source](../translations/fr/docs/section.md)',
    ],
    [
      'translations/en/registry.json',
      JSON.stringify({
        version: 1,
        documents: { 'docs/guide.md': { sourceHash: sourceHash(guide) } },
      }),
    ],
  ])
    await fs.writeFile(path.join(root, file), contents)

  const local = await collect(root)
  assert.ok(local.outputs.has('_portal/steps.md'))
  assert.ok(local.pages.has('docs/project-state.md'))
  assert.ok(local.pages.has('docs/work-items/new.md'))
  assert.match([...local.outputs.values()].join(''), /PROOF_SENTINEL/)
  for (const locale of ['fr', 'en']) {
    const state = await collect(root, locale, { includeProjectProgress: false })
    assert.ok(state.outputs.has('docs/guide.md'))
    assert.ok(state.outputs.has('docs/decisions/technical.md'))
    for (const file of [
      'ROADMAP.md',
      'docs/project-state.md',
      'docs/section.md',
      'docs/work-items/new.md',
      '_portal/steps.md',
    ])
      assert.ok(!state.outputs.has(file), file)
    assert.doesNotMatch(JSON.stringify(state.nav), /Suivi de projet|Project progress/)
    assert.doesNotMatch(
      state.outputs.get('index.md').toString(),
      /Suivi de projet|Project progress/,
    )
    assert.doesNotMatch([...state.outputs.values()].join(''), /SENTINEL/)
    const renderedGuide = state.outputs.get('docs/guide.md').toString()
    assert.match(renderedGuide, /document non publié|unpublished document/)
    assert.doesNotMatch(renderedGuide, /\]\(/)
    assert.ok(!state.diagnostics.some((issue) => issue.file === 'docs/section.md'))
  }
})
test('real project stages group current preparations, reviews and decisions in explicit order', async (t) => {
  const { root, catalog, save } = await organized(t)
  catalog.organization.stages = [
    { id: 'later', title: 'Seconde étape', order: 2 },
    { id: 'first', title: 'Première étape', order: 1 },
  ]
  for (const [dir, phase] of [
    ['work-items', 'Préparation et réalisation'],
    ['reviews', 'Vérifications et retours'],
    ['decisions', 'Décisions et validation'],
  ]) {
    await fs.mkdir(path.join(root, 'docs', dir))
    const name = `docs/${dir}/new.md`
    await fs.writeFile(path.join(root, name), '# Document ' + dir)
    catalog.organization.documents[name] = { kind: 'project', stage: 'first', phase }
  }
  catalog.organization.documents['docs/guide.md'] = {
    kind: 'project',
    stage: 'later',
    phase: 'Cadrage et objectifs',
  }
  await save()
  const state = await collect(root)
  const nav = JSON.stringify(state.nav)
  assert.ok(nav.indexOf('Première étape') < nav.indexOf('Seconde étape'))
  for (const dir of ['work-items', 'reviews', 'decisions']) {
    assert.ok(state.pages.has(`docs/${dir}/new.md`))
    assert.equal(nav.split(`docs/${dir}/new.md`).length, 2)
  }
  assert.match(state.outputs.get('_portal/steps.md').toString(), /Première étape/)
  assert.match(tomlNavigation(state.nav), /^nav = \[\{"Accueil" = "index.md"\}/)
  assert.equal((await collect(root)).digest, state.digest)
})
test('new project documents stay visible with a classification diagnostic, including renames and removals', async (t) => {
  const { root } = await organized(t)
  await fs.mkdir(path.join(root, 'docs/work-items'))
  const file = path.join(root, 'docs/work-items/current.md')
  await fs.writeFile(file, '# Nouvelle préparation')
  const state = await collect(root)
  assert.ok(state.pages.has('docs/work-items/current.md'))
  assert.match(JSON.stringify(state.nav), /Documents à classer/)
  assert.ok(
    state.diagnostics.some(
      (d) => d.file === 'docs/work-items/current.md' && /Classement/.test(d.reason),
    ),
  )
  await fs.rename(file, path.join(root, 'docs/work-items/renamed.md'))
  const renamed = await collect(root)
  assert.ok(!renamed.pages.has('docs/work-items/current.md'))
  assert.ok(renamed.pages.has('docs/work-items/renamed.md'))
  await fs.rm(path.join(root, 'docs/work-items/renamed.md'))
  assert.ok(!(await collect(root)).pages.has('docs/work-items/renamed.md'))
})
test('invalid stage metadata fails before publication', async (t) => {
  const { root, catalog, save } = await organized(t)
  catalog.organization.documents['docs/guide.md'].stage = 'missing'
  await save()
  await assert.rejects(collect(root), /Unknown documentation stage/)
  catalog.organization.stages = [
    { id: 'missing', title: 'Étape' },
    { id: 'missing', title: 'Doublon' },
  ]
  await save()
  await assert.rejects(collect(root), /duplicate documentation stage/)
})

test('organized home cannot silently overwrite a new source at index.md', async (t) => {
  const { root } = await organized(t)
  await fs.writeFile(path.join(root, 'index.md'), '# Nouvelle source')
  await assert.rejects(collect(root), /Reserved documentation route/)
})
test('organization does not relax private link and symlink protections for new project content', async (t) => {
  const { root } = await organized(t)
  await fs.writeFile(path.join(root, 'docs/new.md'), '[Privé](../.env.local)')
  await assert.rejects(collect(root), /Unsafe documentation link/)
  await fs.rm(path.join(root, 'docs/new.md'))
  await fs.symlink('/etc/passwd', path.join(root, 'docs/leak.md'))
  const state = await collect(root)
  assert.ok(!state.pages.has('docs/leak.md'))
  await assert.rejects(safe(root, 'docs/leak.md'), /symlink/)
})

test('Whizam guide publishes nine replacement pages in pedagogical order and keeps histories excluded', async () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const state = await collect(root)
  assert.deepEqual(
    state.nav.map((x) => Object.keys(x)[0]),
    ['Accueil', 'Guide d’utilisation', 'Suivi de projet', 'Documentation technique'],
  )
  assert.deepEqual(
    state.nav[2]['Suivi de projet'].map((entry) => Object.keys(entry)[0]),
    ['État courant', 'Roadmap', 'Étapes du projet'],
  )
  for (const source of [
    'docs/design-system/guide.md',
    'docs/handoff.md',
    'docs/product/project-start.md',
    'docs/product/replacing-project-example.md',
  ]) {
    assert.ok(state.pages.has(source), source + ' remains published')
    assert.ok(
      JSON.stringify(state.nav[3]).includes(source),
      source + ' moved to technical references',
    )
  }
  const guide = state.nav[1]['Guide d’utilisation']
  assert.deepEqual(
    guide.map((x) => Object.keys(x)[0]),
    [
      'Démarrer avec Whizam',
      'Consulter la documentation',
      'Storybook et le design system',
      'Partager votre projet',
      'Modifier le fonctionnement du kit',
    ],
  )
  assert.deepEqual(
    guide[4]['Modifier le fonctionnement du kit'].map((entry) => Object.keys(entry)[0]),
    [
      'Vue d’ensemble',
      'Modifier les rôles des agents et les skills',
      'Modifier les règles de gestion du design system',
      'Modifier la documentation',
      'Modifier l’architecture technique',
    ],
  )
  for (const removed of [
    'preparer-kit',
    'premier-projet',
    'assistant',
    'cadrer-version',
    'demander-evolution',
    'verifier-decider',
    'reprendre-transmettre',
    'questions-frequentes',
  ])
    assert.ok(!state.pages.has('docs/guide-whizam/' + removed + '.md'))
  const sources = [...state.pages.keys()].filter((x) => x.startsWith('docs/guide-whizam/'))
  assert.equal(sources.length, 9)
  for (const source of sources) {
    assert.equal(JSON.stringify(guide).split(source).length, 2)
    assert.ok(!state.diagnostics.some((d) => d.file === source), source)
  }
  const home = state.outputs.get('index.md').toString()
  assert.match(home, /# Concevoir et développer avec Whizam/)
  for (const [label, target] of [
    ['Guide d’utilisation', 'docs/guide-whizam/index.md'],
    ['Documentation technique', 'TECHNICAL-GUIDE.md'],
    ['Suivi de projet', 'docs/project-state.md'],
    ['Partager votre projet', 'docs/guide-whizam/partager-projet.md'],
  ])
    assert.ok(home.includes(`[${label}](${target})`))
  for (const anchor of [
    'documentation-du-projet',
    'documentation-designer',
    'documentation-technique',
  ])
    assert.ok(home.includes(`id="${anchor}"`))
  assert.ok(!home.includes('anciennement Loomata'))
  for (const d of state.classification.filter((x) => x.kind === 'history'))
    assert.ok(!state.pages.has(d.source))
})

test('local presentation assets are published, hashed and bounded to the documentation directory', async (t) => {
  const r = await fixture(t)
  const catalogPath = path.join(r, 'config/documentation/catalog.json')
  const catalog = JSON.parse(await fs.readFile(catalogPath, 'utf8'))
  catalog.presentationAssets = [
    'fonts.css',
    'Inter.ttf',
    'OFL.txt',
    'portal.css',
    'system-theme.js',
    'tool-controls.css',
    'globe.svg',
    'search.svg',
  ]
  await fs.writeFile(catalogPath, JSON.stringify(catalog))
  await fs.mkdir(path.join(r, 'public/documentation'), { recursive: true })
  for (const name of catalog.presentationAssets)
    await fs.writeFile(path.join(r, 'public/documentation', name), 'synthetic-' + name)
  const before = await collect(r)
  assert.equal(before.outputs.get('assets/typography/Inter.ttf').toString(), 'synthetic-Inter.ttf')
  assert.match(before.outputs.get('assets/typography/portal.css').toString(), /synthetic-fonts.css/)
  assert.match(
    before.outputs.get('assets/typography/portal.css').toString(),
    /synthetic-tool-controls.css/,
  )
  assert.equal(before.outputs.get('assets/typography/globe.svg').toString(), 'synthetic-globe.svg')
  await fs.writeFile(path.join(r, 'public/documentation/portal.css'), 'updated-style')
  assert.notEqual((await collect(r)).digest, before.digest)
  assert.equal(
    before.outputs.get('assets/typography/system-theme.js').toString(),
    'synthetic-system-theme.js',
  )
  await fs.writeFile(path.join(r, 'public/documentation/system-theme.js'), 'changed-script')
  const scriptState = await collect(r)
  await fs.writeFile(path.join(r, 'public/documentation/system-theme.js'), 'changed-again')
  assert.notEqual((await collect(r)).digest, scriptState.digest)
  catalog.presentationAssets = ['../private.css']
  await fs.writeFile(catalogPath, JSON.stringify(catalog))
  await assert.rejects(collect(r), /Invalid documentation presentation asset/)
  catalog.presentationAssets = ['fonts.css']
  await fs.writeFile(catalogPath, JSON.stringify(catalog))
  await fs.rm(path.join(r, 'public/documentation/fonts.css'))
  await fs.symlink('/etc/passwd', path.join(r, 'public/documentation/fonts.css'))
  await assert.rejects(collect(r), /symlink/)
})

test('root LICENSE is published byte-for-byte as text, tracked for freshness, without opening other extensionless resources', async (t) => {
  const root = await fixture(t)
  const license = 'MIT License\nCopyright (c) 2026 Synthetic fixture\n'
  await fs.writeFile(path.join(root, 'LICENSE'), license)
  await fs.writeFile(path.join(root, 'docs/guide.md'), '# Usage\n[Licence](../LICENSE)')
  const first = await collect(root)
  const asset = [...first.outputs.keys()].find((name) => /-LICENSE\.txt$/.test(name))
  assert.ok(asset)
  assert.equal(first.outputs.get(asset).toString(), license)
  assert.match(first.outputs.get('docs/guide.md').toString(), /assets\/[^)]+-LICENSE\.txt/)
  await fs.writeFile(path.join(root, 'LICENSE'), license + 'Synthetic update\n')
  assert.notEqual((await collect(root)).digest, first.digest)
  await fs.writeFile(path.join(root, 'INTERNAL'), 'Synthetic unapproved resource')
  await fs.writeFile(path.join(root, 'docs/guide.md'), '# Usage\n[Internal](../INTERNAL)')
  await assert.rejects(collect(root), /Unsupported resource/)
  await fs.writeFile(path.join(root, 'docs/guide.md'), '# Usage\n[Licence](../LICENSE)')
  await fs.rename(path.join(root, 'LICENSE'), path.join(root, 'original-license'))
  await fs.symlink('original-license', path.join(root, 'LICENSE'))
  await assert.rejects(collect(root), /symlink refused/)
})

test('active agent instructions can be excluded without becoming history or leaking through links', async (t) => {
  const r = await fixture(t)
  const catalogPath = path.join(r, 'config/documentation/catalog.json')
  const catalog = JSON.parse(await fs.readFile(catalogPath, 'utf8'))
  catalog.organization = {
    documents: {
      'README.md': { kind: 'history' },
      'docs/old.md': { kind: 'guide', audience: 'agents', published: false },
    },
  }
  await fs.writeFile(catalogPath, JSON.stringify(catalog))
  await fs.writeFile(path.join(r, 'docs/guide.md'), '# Usage\n[Agent source](old.md)')
  const state = await collect(r)
  assert.equal(state.classification.find((x) => x.source === 'docs/old.md').kind, 'guide')
  assert.equal(state.pages.has('docs/old.md'), false)
  assert.ok(![...state.outputs.values()].join('').includes('SECRET_HISTORY_SENTINEL'))
  assert.match(state.outputs.get('docs/guide.md').toString(), /document non publié/)
  assert.ok(state.pages.has('docs/guide.md'), 'unclassified new guides remain published')
  await fs.mkdir(path.join(r, 'docs/work-items'))
  await fs.writeFile(path.join(r, 'docs/work-items/new.md'), '# New project task')
  const next = await collect(r)
  assert.ok(next.pages.has('docs/work-items/new.md'))
  assert.equal(
    next.classification.find((x) => x.source === 'docs/work-items/new.md').kind,
    'project',
  )
  for (const bad of [{ published: 'false' }, { audience: 'unknown' }]) {
    catalog.organization.documents['docs/old.md'] = { kind: 'guide', ...bad }
    await fs.writeFile(catalogPath, JSON.stringify(catalog))
    await assert.rejects(collect(r), /Invalid (publication flag|documentation audience)/)
  }
})

test('presentation templates participate in freshness and reject escaping links', async (t) => {
  const r = await fixture(t)
  await fs.appendFile(path.join(r, 'zensical.toml'), '\ncustom_dir = "overrides"\n')
  const directory = path.join(r, 'config/documentation/overrides')
  await fs.mkdir(path.join(directory, 'partials'), { recursive: true })
  await fs.writeFile(path.join(directory, 'main.html'), 'template-v1')
  await fs.writeFile(path.join(directory, 'partials/nav.html'), 'navigation')
  const before = await collect(r)
  assert.equal(before.presentationTemplates.get('main.html'), 'template-v1')
  await fs.writeFile(path.join(directory, 'main.html'), 'template-v2')
  assert.notEqual((await collect(r)).digest, before.digest)
  await fs.rm(path.join(directory, 'main.html'))
  await fs.symlink('/etc/passwd', path.join(directory, 'main.html'))
  await assert.rejects(collect(r), /symlink/)
})
