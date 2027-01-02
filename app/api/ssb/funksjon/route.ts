import { NextResponse, type NextRequest } from 'next/server'
import { getCurrentIdentity } from '@/lib/auth'
import { erUnderfunksjonKode, lesUnderfunksjoner } from '@/lib/ssb'

/**
 * GET /api/ssb/funksjon?koder=201,202
 *
 * Innlogget leseendepunkt for kostnad per innbygger for valgte underfunksjoner.
 * Henter bare de kodene som er spurt om, og leser bare lageret. Sammenligningen
 * laster dette først når en underfunksjon er valgt, slik at oversikten og
 * hovedområdene ikke må laste alle underfunksjonene.
 */
export const dynamic = 'force-dynamic'

const MAKS_KODER = 20

export async function GET(request: NextRequest) {
  try {
    if (!await getCurrentIdentity()) return NextResponse.json({ error: 'Innlogging kreves.' }, { status: 401 })
  } catch (error) {
    console.error('Autentisering feilet', error)
    return NextResponse.json({ error: 'Autentisering er ikke konfigurert.' }, { status: 503 })
  }

  const koder = [...new Set((request.nextUrl.searchParams.get('koder') ?? '').split(',').map((k) => k.trim()).filter(Boolean))]
  if (!koder.length || koder.length > MAKS_KODER) {
    return NextResponse.json({ error: `Oppgi 1 til ${MAKS_KODER} koder i koder=.` }, { status: 400 })
  }
  const ukjente = koder.filter((k) => !/^\d{3}$/.test(k) || !erUnderfunksjonKode(k))
  if (ukjente.length) {
    return NextResponse.json({ error: `Ukjente underfunksjoner: ${ukjente.join(', ')}.` }, { status: 400 })
  }

  try {
    const { kommunetall, mangler } = await lesUnderfunksjoner(koder)
    return NextResponse.json({
      status: mangler.length ? 'delvis' : 'lagret',
      datasett: { kommunetall },
      mangler,
    })
  } catch (error) {
    console.error('Lesing av underfunksjoner feilet', error)
    return NextResponse.json({ error: 'Kunne ikke lese underfunksjonene.' }, { status: 500 })
  }
}
