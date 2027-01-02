/**
 * Nasjonale kommunetall for størrelsesgrupper: nøkkeltall og kostnad for
 * alle kommuner i landet, og folketall ved utgangen av 4. kvartal (01222).
 *
 * Henter med samme uttrekk som Finnmark-kildene, men med alle 4-sifrede
 * kommunekoder som region. Hver kode står for seg selv per år, så
 * sammenslåinger og nye koder fører ikke til feil tall.
 *
 * Kildene:
 *  - nasjonal:nokkel                  driftsresultat, frie inntekter, fond, lånegjeld, folketall
 *  - nasjonal:kost                    kostnad per innbygger, hovedområdene (+ kraft 321)
 *  - nasjonal:underfunksjon:<kode>    kostnad per innbygger for én underfunksjon, egen lagring
 *
 * Inkrementell henting: ved oppdatering hentes bare inneværende og forrige år
 * (KOSTRA publiseres årlig, og siste års tall kan bli rettet) og år som mangler
 * i lageret. Eldre år endrer seg ikke og beholdes som de er. Se arSomSkalHentes().
 */
import { UNDERFUNKSJONER } from './underfunksjoner'
import { finnDim, flatUt, hentJson, hentMeta, KLASS_BASE, spor, SsbFeil } from './px'
import {
  hentKostraIndikatorer,
  INDIKATORER,
  INDIKATORER_DISPOSISJONSFOND,
  INDIKATORER_NOKKELTALL,
  TJENESTEOMRAADER,
} from './okonomi'
import type { Kommune } from './regioner'
import type { KildeContext, KildePayload } from './kilder'
import type { Kommuneverdi } from './types'

const TABELL_FOLK = '01222'
const TABELL_KOST = '12362'
const ARSMIN = 2015
const FOLK_KOLONNE = 'folk'
const KILDE_NOKKEL = 'nasjonal:nokkel'
const KILDE_KOST = 'nasjonal:kost'
export const UNDERFUNKSJON_PREFIKS = 'nasjonal:underfunksjon:'
/** Hvor lenge årsdata og metadata gjenbrukes innen samme oppdateringskjøring. */
const CACHE_MS = 10 * 60_000

const erKommunekode = (k: string) => /^\d{4}$/.test(k)
const erAarKost = (t: string) => /^\d{4}$/.test(t)
const erKvartalK4 = (t: string) => /^\d{4}K4$/.test(t)

/**
 * Årene som skal hentes nå. Inneværende og forrige år hentes alltid, fordi
 * KOSTRA publiseres med forsinkelse og siste års tall kan bli rettet. Andre år
 * hentes bare hvis de mangler i lageret.
 */
export function arSomSkalHentes(alleAr: number[], lagredeAr: Set<number>, naa = new Date().getUTCFullYear()): number[] {
  return alleAr.filter((y) => y >= naa - 1 || !lagredeAr.has(y)).sort((a, b) => a - b)
}

/**
 * Kommunekodene som gjaldt 1. januar i et gitt år, fra KLASS sin kommune-
 * klassifikasjon (131). Folketall- og tabellregionene har også andre 4-sifrede
 * koder, så vi må filtrere til de som faktisk er kommuner det året.
 */
async function kommunekoderPerAr(ar: number[]): Promise<Map<number, Set<string>>> {
  const ut = new Map<number, Set<string>>()
  for (const y of ar) {
    const svar = (await hentJson(`${KLASS_BASE}/classifications/131/codesAt?date=${y}-01-01`)) as {
      codes?: Array<{ code: string }>
    }
    const koder = (svar.codes ?? []).map((c) => c.code).filter(erKommunekode)
    if (koder.length < 300) throw new SsbFeil(`KLASS ga ${koder.length} kommuner per ${y}-01-01, forventet rundt 357.`)
    ut.set(y, new Set(koder))
  }
  return ut
}

/** Årene en tabell har, mellomlagret kort tid så 80 underfunksjoner ikke henter metadata hver for seg. */
const aarCache = new Map<string, { utlopt: number; ar: number[] }>()
async function tabellAar(tabell: string, erTid: (t: string) => boolean): Promise<number[]> {
  const cached = aarCache.get(tabell)
  if (cached && cached.utlopt > Date.now()) return cached.ar
  const meta = await hentMeta(tabell)
  const dimTid = finnDim(meta, ['Tid', 'Time', 'År'])
  const ar = [...new Set(dimTid.values.filter(erTid).map((t) => Number(t.slice(0, 4))))]
    .filter((y) => y >= ARSMIN && Number.isFinite(y))
    .sort((a, b) => a - b)
  aarCache.set(tabell, { utlopt: Date.now() + CACHE_MS, ar })
  return ar
}

/** Kommunekode brukt som sin egen identitet i alle år. */
function identitet(koder: string[]): Kommune[] {
  return koder.map((c) => ({ key: c, navn: c, navnSSB: c, kode2024: c, koder2020: [c], koder2019: [c] }))
}

/** Folketall ved utgangen av 4. kvartal for de gitte årene, for alle kommuner. */
async function hentFolketall(ar: number[]): Promise<{ rader: Kommuneverdi[]; perAr: Map<number, Set<string>> }> {
  const meta = await hentMeta(TABELL_FOLK)
  const dimRegion = finnDim(meta, ['Region', 'region'])
  const dimInnhold = finnDim(meta, ['ContentsCode'])
  const dimTid = finnDim(meta, ['Tid'])
  const innhold = dimInnhold.values.find((v, i) => /utgangen/i.test(dimInnhold.valueTexts?.[i] ?? v))
  if (!innhold) throw new SsbFeil(`Tabell ${TABELL_FOLK} har ingen måleenhet for folketall ved utgangen av kvartalet.`)

  const kvartal = dimTid.values.filter((t) => erKvartalK4(t) && ar.includes(Number(t.slice(0, 4))))
  const perAr = await kommunekoderPerAr(ar)
  const koder = [...new Set([...perAr.values()].flatMap((s) => [...s]))].filter((c) => dimRegion.values.includes(c))
  const ds = await spor(TABELL_FOLK, {
    query: [
      { code: dimRegion.code, selection: { filter: 'item', values: koder } },
      { code: dimInnhold.code, selection: { filter: 'item', values: [innhold] } },
      { code: dimTid.code, selection: { filter: 'item', values: kvartal } },
    ],
    response: { format: 'json-stat2' },
  })
  const rader: Kommuneverdi[] = []
  for (const rad of flatUt(ds)) {
    if (typeof rad.verdi !== 'number' || !Number.isFinite(rad.verdi)) continue
    const y = Number(rad[dimTid.code].slice(0, 4))
    if (!perAr.get(y)?.has(rad[dimRegion.code])) continue
    rader.push([rad[dimRegion.code], y, FOLK_KOLONNE, rad.verdi])
  }
  return { rader, perAr }
}

export async function hentKildeNasjonalNokkel(ctx: KildeContext): Promise<KildePayload> {
  const behold = (await ctx.lesKilde(KILDE_NOKKEL))?.kommunetall ?? []
  const alleAr = await tabellAar(TABELL_FOLK, erKvartalK4)
  const hentes = arSomSkalHentes(alleAr, new Set(behold.map((r) => r[1])))
  if (!hentes.length) return { kilde: 'kostra:12134 · 12143 · 12137 · ssb:01222', kommunetall: behold, advarsler: [] }

  const { rader, perAr } = await hentFolketall(hentes)
  const kommuner = identitet([...new Set([...perAr.values()].flatMap((s) => [...s]))])
  const arStr = hentes.map(String)
  const advarsler: string[] = []
  let utenTall = 0

  const tabeller = [
    { tabell: '12134', indikatorer: INDIKATORER },
    {
      tabell: '12143',
      indikatorer: INDIKATORER_DISPOSISJONSFOND,
      alternativ: {
        kandidater: ['Regnskapsbegrep', 'regnskapsbegrep'],
        enhetMatch: (t: string) => /prosent/i.test(t),
        enhetBeskrivelse: 'prosent av brutto driftsinntekter',
      },
    },
    {
      tabell: '12137',
      indikatorer: INDIKATORER_NOKKELTALL,
      alternativ: {
        kandidater: ['Regnskapsbegrep', 'regnskapsbegrep'],
        enhetMatch: (t: string) => /per innbygger/i.test(t),
        enhetBeskrivelse: 'beløp per innbygger (kr)',
      },
    },
  ]
  for (const t of tabeller) {
    const { fakta, advarsler: a } = await hentKostraIndikatorer(t.tabell, t.indikatorer, arStr, kommuner, t.alternativ)
    for (const f of fakta) if (perAr.get(f[1])?.has(f[0])) rader.push([f[0], f[1], f[2], f[3]])
    for (const m of a) {
      // «ingen tall» per kommune og år er forventet for kommuner som ikke finnes i alle tabellens år.
      if (/: ingen tall i tabell/.test(m)) utenTall++
      else advarsler.push(m)
    }
  }
  if (utenTall) advarsler.push(`${utenTall} kommune-år uten tall i nøkkeltabellene (forventet for kommuner som ikke finnes alle år).`)

  const hentesSet = new Set(hentes)
  return {
    kilde: 'kostra:12134 · 12143 · 12137 · ssb:01222',
    kommunetall: [...behold.filter((r) => !hentesSet.has(r[1])), ...rader],
    advarsler,
  }
}

/** Dimensjonene og kodene i 12362 som trengs for å lese kostnad per innbygger. */
async function kostDimensjoner() {
  const meta = await hentMeta(TABELL_KOST)
  const dimRegion = finnDim(meta, ['region', 'Region'])
  const dimFunksjon = finnDim(meta, ['funksjon', 'Funksjon'])
  const dimArt = finnDim(meta, ['art', 'Art'])
  const dimTid = finnDim(meta, ['Tid', 'Time', 'År'])
  const dimInnhold = finnDim(meta, ['ContentsCode'])

  const artKode = dimArt.values.find((v, i) => /netto driftsutgifter/i.test(dimArt.valueTexts?.[i] ?? v))
  const innholdKode = dimInnhold.values.find((v, i) => /per innbygger/i.test(dimInnhold.valueTexts?.[i] ?? v))
  if (!artKode || !innholdKode) throw new SsbFeil(`Tabell ${TABELL_KOST} mangler art eller måleenhet for kr per innbygger.`)
  return { dimRegion, dimFunksjon, dimArt, dimTid, dimInnhold, artKode, innholdKode }
}

export async function hentKildeNasjonalKost(ctx: KildeContext): Promise<KildePayload> {
  const forrige = await ctx.lesKilde(KILDE_KOST)
  const behold = forrige?.kommunetall ?? []
  const alleAr = await tabellAar(TABELL_KOST, erAarKost)
  const hentes = arSomSkalHentes(alleAr, new Set(behold.map((r) => r[1])))
  if (!hentes.length) {
    return { kilde: `kostra:${TABELL_KOST} · klass:131`, kommunetall: behold, kommunenavn: forrige?.kommunenavn, advarsler: [] }
  }

  const { dimRegion, dimFunksjon, dimArt, dimTid, dimInnhold, artKode, innholdKode } = await kostDimensjoner()

  // Kraft (321) ligger under næringsforvaltning (FGK4). Vi henter den egen, slik at tabellen
  // «uten kraftfunksjon» kan beregnes for alle kommuner. Underfunksjonene har egne kilder.
  const EKSTRA = [{ funksjon: '321', nokkel: 'kost_kraft321' }]
  const aktive = [...TJENESTEOMRAADER, ...EKSTRA].filter((t) => dimFunksjon.values.includes(t.funksjon))
  const perAr = await kommunekoderPerAr(hentes)
  const koder = [...new Set([...perAr.values()].flatMap((s) => [...s]))].filter((c) => dimRegion.values.includes(c))
  const rader: Kommuneverdi[] = []

  for (const y of hentes) {
    const ds = await spor(TABELL_KOST, {
      query: [
        { code: dimRegion.code, selection: { filter: 'item', values: koder } },
        { code: dimFunksjon.code, selection: { filter: 'item', values: aktive.map((t) => t.funksjon) } },
        { code: dimArt.code, selection: { filter: 'item', values: [artKode] } },
        { code: dimInnhold.code, selection: { filter: 'item', values: [innholdKode] } },
        { code: dimTid.code, selection: { filter: 'item', values: [String(y)] } },
      ],
      response: { format: 'json-stat2' },
    })
    for (const rad of flatUt(ds)) {
      const tjeneste = aktive.find((t) => t.funksjon === rad[dimFunksjon.code])
      if (!tjeneste || typeof rad.verdi !== 'number' || !Number.isFinite(rad.verdi)) continue
      if (!perAr.get(y)?.has(rad[dimRegion.code])) continue
      rader.push([rad[dimRegion.code], y, tjeneste.nokkel, rad.verdi])
    }
  }
  // Kommunenavn for alle kommuner i siste år, til tabeller som lister kommuner (f.eks. næringsforvaltning).
  const sisteAr = alleAr.at(-1)
  const navnSvar = sisteAr
    ? ((await hentJson(`${KLASS_BASE}/classifications/131/codesAt?date=${sisteAr}-01-01`)) as {
        codes?: Array<{ code: string; name: string }>
      })
    : { codes: [] }
  const kommunenavn: Array<[string, string]> = (navnSvar.codes ?? [])
    .filter((c) => erKommunekode(c.code))
    .map((c) => [c.code, c.name])

  const hentesSet = new Set(hentes)
  return {
    kilde: `kostra:${TABELL_KOST} · klass:131`,
    kommunetall: [...behold.filter((r) => !hentesSet.has(r[1])), ...rader],
    kommunenavn,
    advarsler: [],
  }
}

/**
 * Årsrader for ALLE underfunksjonene, med én SSB-spørring per år. Kildene for
 * de enkelte underfunksjonene i samme oppdateringskjøring trenger de samme
 * årene, så de deler resultatet i stedet for å spørre SSB 80 ganger.
 */
const underCache = new Map<number, { utlopt: number; rader: Kommuneverdi[] }>()
async function underfunksjonRader(ar: number[]): Promise<Kommuneverdi[]> {
  const manglende = ar.filter((y) => (underCache.get(y)?.utlopt ?? 0) < Date.now())
  if (manglende.length) {
    const { dimRegion, dimFunksjon, dimArt, dimTid, dimInnhold, artKode, innholdKode } = await kostDimensjoner()
    const kodene = UNDERFUNKSJONER.map((u) => u.funksjon).filter((f) => dimFunksjon.values.includes(f))
    const perAr = await kommunekoderPerAr(manglende)
    const koder = [...new Set([...perAr.values()].flatMap((s) => [...s]))].filter((c) => dimRegion.values.includes(c))
    for (const y of manglende) {
      const ds = await spor(TABELL_KOST, {
        query: [
          { code: dimRegion.code, selection: { filter: 'item', values: koder } },
          { code: dimFunksjon.code, selection: { filter: 'item', values: kodene } },
          { code: dimArt.code, selection: { filter: 'item', values: [artKode] } },
          { code: dimInnhold.code, selection: { filter: 'item', values: [innholdKode] } },
          { code: dimTid.code, selection: { filter: 'item', values: [String(y)] } },
        ],
        response: { format: 'json-stat2' },
      })
      const rader: Kommuneverdi[] = []
      for (const rad of flatUt(ds)) {
        if (typeof rad.verdi !== 'number' || !Number.isFinite(rad.verdi)) continue
        if (!perAr.get(y)?.has(rad[dimRegion.code])) continue
        rader.push([rad[dimRegion.code], y, `kost_f${rad[dimFunksjon.code]}`, rad.verdi])
      }
      underCache.set(y, { utlopt: Date.now() + CACHE_MS, rader })
    }
  }
  return ar.flatMap((y) => underCache.get(y)?.rader ?? [])
}

/**
 * Henterfunksjon for én underfunksjon. Hver underfunksjon lagres for seg, slik
 * at en visning bare leser de kodene den trenger.
 */
export function lagHentUnderfunksjon(kode: string): (ctx: KildeContext) => Promise<KildePayload> {
  const id = `${UNDERFUNKSJON_PREFIKS}${kode}`
  const nokkel = `kost_f${kode}`
  return async (ctx) => {
    const behold = (await ctx.lesKilde(id))?.kommunetall ?? []
    const alleAr = await tabellAar(TABELL_KOST, erAarKost)
    const hentes = arSomSkalHentes(alleAr, new Set(behold.map((r) => r[1])))
    if (!hentes.length) return { kilde: `kostra:${TABELL_KOST}`, kommunetall: behold, advarsler: [] }

    const nye = (await underfunksjonRader(hentes)).filter((r) => r[2] === nokkel)
    const hentesSet = new Set(hentes)
    return {
      kilde: `kostra:${TABELL_KOST}`,
      kommunetall: [...behold.filter((r) => !hentesSet.has(r[1])), ...nye],
      advarsler: [],
    }
  }
}
