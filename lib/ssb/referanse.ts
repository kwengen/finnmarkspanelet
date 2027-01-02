/**
 * Nasjonal referansegruppe for kostnad per innbygger (tabell 12362), brukt
 * til å sette en kommune opp mot kommuner av tilsvarende størrelse.
 *
 * Gruppen er alle kommuner med 5 000 til under 10 000 innbyggere ved
 * utgangen av 4. kvartal samme år (folketall fra tabell 01222), uten
 * kommunen som sammenlignes. Vi lagrer bare statistikken per funksjon
 * (gjennomsnitt, median og trimmet gjennomsnitt), ikke tallene for hver
 * kommune. Det holder datasettet lite.
 *
 * Gjennomsnitt og median er uvektede. Trimmet gjennomsnitt fjerner de
 * høyeste og laveste 10 prosentene av kommunene i hver ende.
 */
import { finnDim, flatUt, hentMeta, spor, SsbFeil } from './px'
import { kodeneFor, type Kommune } from './regioner'
import type { KildeContext, KildePayload } from './kilder'
import type { Referanserad } from './types'

const TABELL_KOSTRA = '12362'
const TABELL_FOLKETALL = '01222'
const ARSMIN = 2020
const REFERANSE_MIN = 5_000
const REFERANSE_MAKS = 10_000
const TRIM_ANDEL = 0.1
/** Grenser for rimelighetskontroll i validate.ts: gruppen skal være ca. 70. */
export const REFERANSE_N_MIN = 50
export const REFERANSE_N_MAKS = 90

/**
 * Funksjonene som er omtalt i KOSTRA-analysen for Vadsø (2025): samlede
 * FGK-grupper først, deretter underfunksjonene de summerer til. Eiendom
 * (FGK6a) overlapper andre grupper og skal ikke summeres.
 */
export const REFERANSE_FUNKSJONER: string[] = [
  'FGK9', '257', '258', '241', '234', '233', '256', '261', '232', '253',
  'FGK1b', '120', '130', '121',
  'FGK12', '281', '275', '242', '243', '273', '276',
  'FGK13', '244', '251', '252',
  'FGK8b', '202', '222', '213', '215', '223',
  'FGK7', '201', '211', '221',
  'FGK2', '370', '380', '375', '377', '383', '373', '386', '381', '231', '385',
  'FGK5', '332', '330',
  'FGK1a', '100', '110',
  'FGK17', '338', '339',
  'FGK3', '301', '302', '303', '335', '360', '365',
  'FGK16', '265', '315', '283',
  'FGK14', '340', '345', '350', '353', '354', '355',
  'FGK15', '390', '392', '393',
  'FGK1c', '170', '171', '172', '173', '180',
  'FGK4', '320', '321', '322', '325', '329',
  'FGK6a',
]

const rund2 = (x: number) => Math.round(x * 100) / 100

/** Gjennomsnitt, median og trimmet gjennomsnitt av en liste kr-verdier. */
export function statistikk(verdier: number[]): { n: number; gjsnitt: number; median: number; trim: number } {
  const n = verdier.length
  if (n < 10) throw new SsbFeil(`For få verdier til statistikk: ${n}.`)
  const s = [...verdier].sort((a, b) => a - b)
  const gjsnitt = s.reduce((a, b) => a + b, 0) / n
  const median = n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2
  const k = Math.floor(n * TRIM_ANDEL)
  const midt = s.slice(k, n - k)
  const trim = midt.reduce((a, b) => a + b, 0) / midt.length
  return { n, gjsnitt: rund2(gjsnitt), median: rund2(median), trim: rund2(trim) }
}

/** Kommunene i referansegruppen for ett år: folketall i intervallet, unntatt kommunen selv. */
export function referansegruppe(folketall: Map<string, number>, ekskluder: string[]): string[] {
  const ut = new Set(ekskluder)
  return [...folketall.entries()]
    .filter(([kode, antall]) => /^\d{4}$/.test(kode) && !ut.has(kode) && antall >= REFERANSE_MIN && antall < REFERANSE_MAKS)
    .map(([kode]) => kode)
    .sort()
}

export async function hentKildeReferanse(ctx: KildeContext): Promise<KildePayload> {
  const advarsler: string[] = []
  const vadso = ctx.kommuner.find((k: Kommune) => k.key === 'vadso')
  if (!vadso) throw new SsbFeil('Vadsø mangler i kommuneregisteret.')

  const [meta, metaFolk] = await Promise.all([hentMeta(TABELL_KOSTRA), hentMeta(TABELL_FOLKETALL)])
  const dimRegion = finnDim(meta, ['region', 'Region'])
  const dimFunksjon = finnDim(meta, ['funksjon', 'Funksjon'])
  const dimArt = finnDim(meta, ['art', 'Art'])
  const dimTid = finnDim(meta, ['Tid', 'Time', 'År'])
  const dimInnhold = finnDim(meta, ['ContentsCode'])

  const artKode = dimArt.values.find((v, i) => /netto driftsutgifter/i.test(dimArt.valueTexts?.[i] ?? v))
  const innholdKode = dimInnhold.values.find((v, i) => /per innbygger/i.test(dimInnhold.valueTexts?.[i] ?? v))
  if (!artKode || !innholdKode) throw new SsbFeil(`Tabell ${TABELL_KOSTRA} mangler art eller måleenhet for kr per innbygger.`)

  const funksjoner = REFERANSE_FUNKSJONER.filter((f) => dimFunksjon.values.includes(f))
  const mangler = REFERANSE_FUNKSJONER.filter((f) => !dimFunksjon.values.includes(f))
  if (mangler.length) advarsler.push(`referanse: funksjonskoder finnes ikke i tabell ${TABELL_KOSTRA}: ${mangler.join(', ')}.`)

  const dimRegionF = finnDim(metaFolk, ['Region', 'region'])
  const dimInnholdF = finnDim(metaFolk, ['ContentsCode'])
  const dimTidF = finnDim(metaFolk, ['Tid'])
  const folkKode = dimInnholdF.values.find((v, i) => /utgangen/i.test(dimInnholdF.valueTexts?.[i] ?? v))
  if (!folkKode) throw new SsbFeil(`Tabell ${TABELL_FOLKETALL} har ingen måleenhet for folketall ved utgangen av kvartalet.`)

  const tidKost = new Set(dimTid.values)
  const ar: number[] = []
  for (let y = ARSMIN; y <= new Date().getFullYear(); y++) if (tidKost.has(String(y))) ar.push(y)
  if (!ar.length) throw new SsbFeil(`Ingen år fra ${ARSMIN} finnes i tabell ${TABELL_KOSTRA}.`)

  const tidFolk = new Set(dimTidF.values)
  const kvartal = ar.map((y) => `${y}K4`).filter((t) => tidFolk.has(t))
  const folkDs = await spor(TABELL_FOLKETALL, {
    query: [
      { code: dimRegionF.code, selection: { filter: 'all', values: ['*'] } },
      { code: dimInnholdF.code, selection: { filter: 'item', values: [folkKode] } },
      { code: dimTidF.code, selection: { filter: 'item', values: kvartal } },
    ],
    response: { format: 'json-stat2' },
  })
  const folk = new Map<string, Map<number, number>>() // kode → år → folketall
  for (const rad of flatUt(folkDs)) {
    const tid = rad[dimTidF.code]
    const kode = rad[dimRegionF.code]
    if (typeof rad.verdi !== 'number' || !tid) continue
    const y = Number(tid.slice(0, 4))
    if (!folk.has(kode)) folk.set(kode, new Map())
    folk.get(kode)!.set(y, rad.verdi)
  }

  const referanse: Referanserad[] = []
  for (const y of ar) {
    const folkIAr = new Map<string, number>()
    for (const [kode, perAr] of folk) {
      const antall = perAr.get(y)
      if (antall !== undefined) folkIAr.set(kode, antall)
    }
    const vadsoKoder = kodeneFor(vadso, y).filter((c) => dimRegion.values.includes(c))
    const vadsoFolk = vadsoKoder.map((c) => folkIAr.get(c)).find((v): v is number => v !== undefined)
    if (vadsoFolk === undefined) {
      advarsler.push(`referanse ${y}: Vadsø mangler folketall i tabell ${TABELL_FOLKETALL}.`)
      continue
    }

    const gruppe = referansegruppe(folkIAr, vadsoKoder).filter((c) => dimRegion.values.includes(c))
    if (gruppe.length < REFERANSE_N_MIN || gruppe.length > REFERANSE_N_MAKS) {
      throw new SsbFeil(`Referansegruppen for ${y} har ${gruppe.length} kommuner, utenfor ${REFERANSE_N_MIN}–${REFERANSE_N_MAKS}.`)
    }

    const ds = await spor(TABELL_KOSTRA, {
      query: [
        { code: dimRegion.code, selection: { filter: 'item', values: [...gruppe, ...vadsoKoder] } },
        { code: dimFunksjon.code, selection: { filter: 'item', values: funksjoner } },
        { code: dimArt.code, selection: { filter: 'item', values: [artKode] } },
        { code: dimInnhold.code, selection: { filter: 'item', values: [innholdKode] } },
        { code: dimTid.code, selection: { filter: 'item', values: [String(y)] } },
      ],
      response: { format: 'json-stat2' },
    })
    const verdi = new Map<string, number>() // `${region}|${funksjon}` → kr per innbygger
    for (const rad of flatUt(ds)) {
      if (typeof rad.verdi === 'number' && Number.isFinite(rad.verdi)) verdi.set(`${rad[dimRegion.code]}|${rad[dimFunksjon.code]}`, rad.verdi)
    }

    for (const f of funksjoner) {
      const vals = gruppe.map((c) => verdi.get(`${c}|${f}`)).filter((v): v is number => v !== undefined)
      const vadsoVerdi = vadsoKoder.map((c) => verdi.get(`${c}|${f}`)).find((v): v is number => v !== undefined)
      if (vadsoVerdi === undefined || vals.length < 10) {
        advarsler.push(`referanse ${y} ${f}: for få verdier (Vadsø ${vadsoVerdi === undefined ? 'mangler' : 'finnes'}, referanse ${vals.length}).`)
        continue
      }
      if (vals.length < gruppe.length) {
        advarsler.push(`referanse ${y} ${f}: ${gruppe.length - vals.length} kommune(r) i gruppen mangler tall og er utelatt.`)
      }
      const s = statistikk(vals)
      referanse.push([f, y, 'vadso', vadsoVerdi], [f, y, 'gjsnitt', s.gjsnitt], [f, y, 'median', s.median], [f, y, 'trim', s.trim])
    }
    referanse.push(['_folk', y, 'vadso', vadsoFolk], ['_ref', y, 'n', gruppe.length])
  }

  return { kilde: `kostra:${TABELL_KOSTRA} · ssb:${TABELL_FOLKETALL}`, referanse, advarsler }
}
