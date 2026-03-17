// server.js — LlamaLeague API (Express)
// Corre en Render como servicio web persistente

require('dotenv').config()
const express      = require('express')
const cors         = require('cors')
const cookieParser = require('cookie-parser')
const { getIronSession } = require('iron-session')
const { createClient }   = require('@supabase/supabase-js')

const app  = express()
const PORT = process.env.PORT || 4000

// ─── Supabase ──────────────────────────────────────────────────────────────────
const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
)

// ─── Middleware ───────────────────────────────────────────────────────────────
app.use(cors({
  origin:      process.env.FRONTEND_URL || 'http://localhost:3000',
  credentials: true,
}))
app.use(express.json())
app.use(cookieParser())

// ─── iron-session helper ──────────────────────────────────────────────────────
const SESSION_OPTIONS = {
  password:   process.env.SESSION_SECRET,
  cookieName: 'llamaleague_session',
  cookieOptions: {
    secure:   process.env.NODE_ENV === 'production',
    httpOnly: true,
    sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
    maxAge:   60 * 60 * 24 * 30,
  },
}

function getSession(req, res) {
  return getIronSession(req, res, SESSION_OPTIONS)
}

// ─── AUTH ─────────────────────────────────────────────────────────────────────

// GET /api/auth/steam — redirige a Steam
app.get('/api/auth/steam', (req, res) => {
  const base    = process.env.API_URL || `http://localhost:${PORT}`
  const returnTo = `${base}/api/auth/callback`
  const params  = new URLSearchParams({
    'openid.ns':         'http://specs.openid.net/auth/2.0',
    'openid.mode':       'checkid_setup',
    'openid.return_to':  returnTo,
    'openid.realm':      base,
    'openid.identity':   'http://specs.openid.net/auth/2.0/identifier_select',
    'openid.claimed_id': 'http://specs.openid.net/auth/2.0/identifier_select',
  })
  res.redirect(`https://steamcommunity.com/openid/login?${params}`)
})

// GET /api/auth/callback — Steam redirige aquí
app.get('/api/auth/callback', async (req, res) => {
  const frontend = process.env.FRONTEND_URL || 'http://localhost:3000'
  try {
    // 1. Verificar firma OpenID
    const params = new URLSearchParams(req.query)
    params.set('openid.mode', 'check_authentication')
    const check = await fetch('https://steamcommunity.com/openid/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    })
    const text = await check.text()
    if (!text.includes('is_valid:true')) return res.redirect(`${frontend}/?error=invalid_openid`)

    // 2. Extraer SteamID
    const match   = req.query['openid.claimed_id']?.match(/\/openid\/id\/(\d+)$/)
    const steamId = match?.[1]
    if (!steamId) return res.redirect(`${frontend}/?error=no_steamid`)

    // 3. Perfil Steam
    const steamRes  = await fetch(`https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/?key=${process.env.STEAM_API_KEY}&steamids=${steamId}`)
    const steamData = await steamRes.json()
    const profile   = steamData?.response?.players?.[0]
    if (!profile) return res.redirect(`${frontend}/?error=steam_api`)

    // 4. Upsert en Supabase
    const { data: user, error } = await supabase
      .from('users')
      .upsert({ steam_id: steamId, username: profile.personaname, avatar_url: profile.avatarfull, profile_url: profile.profileurl, updated_at: new Date().toISOString() }, { onConflict: 'steam_id' })
      .select().single()
    if (error) return res.redirect(`${frontend}/?error=db`)

    // 5. Sesión
    const session = await getSession(req, res)
    session.user = { id: user.id, steam_id: user.steam_id, username: user.username, avatar_url: user.avatar_url, type: user.type }
    await session.save()

    // 6. Redirigir al frontend
    const dest = user.type ? '/panel' : '/onboarding'
    res.redirect(`${frontend}${dest}`)
  } catch (err) {
    console.error('Auth callback error:', err.message)
    res.redirect(`${frontend}/?error=server`)
  }
})

// GET /api/auth/me
app.get('/api/auth/me', async (req, res) => {
  const session = await getSession(req, res)
  res.json({ user: session.user ?? null })
})

// GET /api/auth/logout
app.get('/api/auth/logout', async (req, res) => {
  const session = await getSession(req, res)
  session.destroy()
  res.redirect(process.env.FRONTEND_URL || 'http://localhost:3000')
})

// POST /api/auth/set-type
app.post('/api/auth/set-type', async (req, res) => {
  const session = await getSession(req, res)
  if (!session.user) return res.status(401).json({ error: 'No autenticado' })
  const { type } = req.body
  if (!['player', 'streamer'].includes(type)) return res.status(400).json({ error: 'Tipo invalido' })
  const { error } = await supabase.from('users').update({ type, updated_at: new Date().toISOString() }).eq('id', session.user.id)
  if (error) return res.status(500).json({ error: error.message })
  session.user.type = type
  await session.save()
  res.json({ ok: true })
})

// ─── COMUNIDAD ────────────────────────────────────────────────────────────────

// POST /api/comunidad/crear
app.post('/api/comunidad/crear', async (req, res) => {
  const session = await getSession(req, res)
  if (!session.user) return res.status(401).json({ error: 'No autenticado' })
  if (session.user.type !== 'streamer') return res.status(403).json({ error: 'Solo streamers' })

  const { name, tag, description, platform, channel_url, access_mode } = req.body
  if (!name?.trim()) return res.status(400).json({ error: 'Nombre obligatorio' })
  if (!/^[a-z0-9-]{2,20}$/.test(tag)) return res.status(400).json({ error: 'Tag invalido' })
  if (!channel_url?.trim()) return res.status(400).json({ error: 'URL del canal obligatoria' })
  if (!['open','subs_only','whitelist'].includes(access_mode)) return res.status(400).json({ error: 'Modo invalido' })

  const { data: existing } = await supabase.from('communities').select('id').eq('tag', tag).single()
  if (existing) return res.status(400).json({ error: 'Tag ya en uso' })

  const { data: miComunidad } = await supabase.from('communities').select('id').eq('owner_id', session.user.id).single()
  if (miComunidad) return res.status(400).json({ error: 'Ya tienes una comunidad' })

  const { data, error } = await supabase.from('communities')
    .insert({ owner_id: session.user.id, name: name.trim(), tag, description: description?.trim()||null, platform, channel_url: channel_url.trim(), access_mode })
    .select().single()
  if (error) return res.status(500).json({ error: error.message })
  res.json({ ok: true, community: data })
})

// GET /api/comunidad/mia
app.get('/api/comunidad/mia', async (req, res) => {
  const session = await getSession(req, res)
  if (!session.user) return res.status(401).json({ error: 'No autenticado' })
  const { data } = await supabase.from('communities').select('*').eq('owner_id', session.user.id).single()
  res.json({ community: data ?? null })
})

// POST /api/comunidad/unirse
app.post('/api/comunidad/unirse', async (req, res) => {
  const session = await getSession(req, res)
  if (!session.user) return res.status(401).json({ error: 'No autenticado' })
  const { community_id } = req.body
  if (!community_id) return res.status(400).json({ error: 'Falta community_id' })

  const { data: community } = await supabase.from('communities').select('id,access_mode').eq('id', community_id).single()
  if (!community) return res.status(404).json({ error: 'Comunidad no encontrada' })
  if (community.access_mode === 'whitelist') return res.status(403).json({ error: 'Requiere aprobacion manual' })

  const { data: existing } = await supabase.from('roster').select('id').eq('community_id', community_id).eq('user_id', session.user.id).single()
  if (existing) return res.status(400).json({ error: 'Ya eres miembro' })

  const { error } = await supabase.from('roster').insert({ community_id, user_id: session.user.id, approved: community.access_mode === 'open' })
  if (error) return res.status(500).json({ error: error.message })
  res.json({ ok: true })
})

// ─── SALAS ────────────────────────────────────────────────────────────────────

// POST /api/salas/crear
app.post('/api/salas/crear', async (req, res) => {
  const session = await getSession(req, res)
  if (!session.user) return res.status(401).json({ error: 'No autenticado' })
  if (session.user.type !== 'streamer') return res.status(403).json({ error: 'Solo streamers' })

  const { community_id, mode, wo_timer, server, balance, notes } = req.body
  if (!community_id) return res.status(400).json({ error: 'Falta community_id' })
  if (!['ap','cm','turbo','ar'].includes(mode)) return res.status(400).json({ error: 'Modo invalido' })
  if (!['peru','chile','brazil','argentina','us_east'].includes(server)) return res.status(400).json({ error: 'Servidor invalido' })
  if (![3,5,10].includes(wo_timer)) return res.status(400).json({ error: 'Timer WO invalido' })

  const { data: community } = await supabase.from('communities').select('id,owner_id').eq('id', community_id).eq('owner_id', session.user.id).single()
  if (!community) return res.status(403).json({ error: 'Sin permiso sobre esta comunidad' })

  const { data: salaAbierta } = await supabase.from('lobbies').select('id').eq('community_id', community_id).in('status', ['waiting','active']).single()
  if (salaAbierta) return res.status(400).json({ error: 'Ya tienes una sala activa' })

  const password = Math.random().toString(36).slice(2, 8).toUpperCase()
  const { data: sala, error } = await supabase.from('lobbies')
    .insert({ community_id, created_by: session.user.id, mode, server, wo_timer, balance_mmr: balance ?? true, notes: notes?.trim()||null, password, status: 'queued', player_count: 0 })
    .select().single()
  if (error) return res.status(500).json({ error: error.message })
  res.json({ ok: true, sala })
})

// GET /api/salas/:id
app.get('/api/salas/:id', async (req, res) => {
  const session = await getSession(req, res)
  if (!session.user) return res.status(401).json({ error: 'No autenticado' })

  const { data: sala, error } = await supabase.from('lobbies').select('*').eq('id', req.params.id).single()
  if (error || !sala) return res.status(404).json({ error: 'Sala no encontrada' })

  const { data: lobbyPlayers } = await supabase.from('lobby_players')
    .select('user_id, confirmed, team, joined_at, user:user_id ( username, avatar_url, steam_id )')
    .eq('lobby_id', req.params.id).order('joined_at', { ascending: true })

  const players = (lobbyPlayers ?? []).map(p => ({
    user_id: p.user_id, username: p.user?.username, avatar_url: p.user?.avatar_url,
    steam_id: p.user?.steam_id, confirmed: p.confirmed, team: p.team, joined_at: p.joined_at,
  }))
  res.json({ sala, players })
})

// POST /api/salas/:id/unirse
app.post('/api/salas/:id/unirse', async (req, res) => {
  const session = await getSession(req, res)
  if (!session.user) return res.status(401).json({ error: 'No autenticado' })

  const { data: sala } = await supabase.from('lobbies').select('*').eq('id', req.params.id).single()
  if (!sala) return res.status(404).json({ error: 'Sala no encontrada' })
  if (!['queued','waiting'].includes(sala.status)) return res.status(400).json({ error: 'Sala no acepta jugadores' })

  const { count } = await supabase.from('lobby_players').select('*', { count:'exact', head:true }).eq('lobby_id', req.params.id).eq('confirmed', true)
  if (count >= 10) return res.status(400).json({ error: 'Sala llena' })

  const { data: member } = await supabase.from('roster').select('id,approved').eq('community_id', sala.community_id).eq('user_id', session.user.id).single()
  if (!member)          return res.status(403).json({ error: 'No eres miembro' })
  if (!member.approved) return res.status(403).json({ error: 'Membresia pendiente' })

  const { error } = await supabase.from('lobby_players').upsert({ lobby_id: req.params.id, user_id: session.user.id, confirmed: true, joined_at: new Date().toISOString() }, { onConflict: 'lobby_id,user_id' })
  if (error) return res.status(500).json({ error: error.message })

  await supabase.from('lobbies').update({ player_count: (count ?? 0) + 1 }).eq('id', req.params.id)
  res.json({ ok: true })
})

// POST /api/salas/:id/iniciar
app.post('/api/salas/:id/iniciar', async (req, res) => {
  const session = await getSession(req, res)
  if (!session.user) return res.status(401).json({ error: 'No autenticado' })

  const { data: sala } = await supabase.from('lobbies').select('created_by,status,player_count').eq('id', req.params.id).single()
  if (!sala) return res.status(404).json({ error: 'Sala no encontrada' })
  if (sala.created_by !== session.user.id) return res.status(403).json({ error: 'Solo el streamer' })
  if (sala.status !== 'waiting') return res.status(400).json({ error: 'Sala no en espera' })
  if (sala.player_count < 6) return res.status(400).json({ error: 'Minimo 6 jugadores' })

  await supabase.from('lobbies').update({ status:'active', started_at: new Date().toISOString() }).eq('id', req.params.id)
  res.json({ ok: true })
})

// POST /api/salas/:id/cancelar
app.post('/api/salas/:id/cancelar', async (req, res) => {
  const session = await getSession(req, res)
  if (!session.user) return res.status(401).json({ error: 'No autenticado' })

  const { data: sala } = await supabase.from('lobbies').select('created_by,status').eq('id', req.params.id).single()
  if (!sala) return res.status(404).json({ error: 'Sala no encontrada' })
  if (sala.created_by !== session.user.id) return res.status(403).json({ error: 'Solo el streamer' })
  if (!['queued','waiting'].includes(sala.status)) return res.status(400).json({ error: 'No se puede cancelar' })

  await supabase.from('lobbies').update({ status:'cancelled', ended_at: new Date().toISOString() }).eq('id', req.params.id)
  res.json({ ok: true })
})

// POST /api/salas/:id/win-radiant
app.post('/api/salas/:id/win-radiant', (req, res) => reportarGanador(req, res, 'radiant'))

// POST /api/salas/:id/win-dire
app.post('/api/salas/:id/win-dire', (req, res) => reportarGanador(req, res, 'dire'))

async function reportarGanador(req, res, winner) {
  const session = await getSession(req, res)
  if (!session.user) return res.status(401).json({ error: 'No autenticado' })

  const { data: sala } = await supabase.from('lobbies').select('created_by,status,community_id').eq('id', req.params.id).single()
  if (!sala) return res.status(404).json({ error: 'Sala no encontrada' })
  if (sala.created_by !== session.user.id) return res.status(403).json({ error: 'Solo el streamer' })
  if (sala.status !== 'active') return res.status(400).json({ error: 'Sala no activa' })

  const { data: players } = await supabase.from('lobby_players').select('user_id,team').eq('lobby_id', req.params.id).eq('confirmed', true)
  await applyMatchResult(req.params.id, winner, sala.community_id, players ?? [])
  res.json({ ok: true })
}

// ─── PANEL STATS ──────────────────────────────────────────────────────────────
app.get('/api/panel/stats', async (req, res) => {
  const session = await getSession(req, res)
  if (!session.user) return res.status(401).json({ error: 'No autenticado' })

  const userId = session.user.id
  const startOfMonth = new Date(); startOfMonth.setDate(1); startOfMonth.setHours(0,0,0,0)

  const { count: salas_mes } = await supabase.from('lobbies').select('*', { count:'exact', head:true }).eq('created_by', userId).gte('created_at', startOfMonth.toISOString())
  const { data: lobbyIds }   = await supabase.from('lobbies').select('id').eq('created_by', userId)

  let jugadores = 0
  if (lobbyIds?.length) {
    const { count } = await supabase.from('lobby_players').select('user_id', { count:'exact', head:true }).in('lobby_id', lobbyIds.map(l => l.id))
    jugadores = count ?? 0
  }

  const { data: finalizadas } = await supabase.from('lobbies').select('winner').eq('created_by', userId).eq('status', 'completed').not('winner', 'is', null)
  const rad_wins  = finalizadas?.filter(l => l.winner === 'radiant').length ?? 0
  const dire_wins = finalizadas?.filter(l => l.winner === 'dire').length    ?? 0

  res.json({ salas_mes, jugadores, rad_wins, dire_wins })
})

// ─── Ranking helper ───────────────────────────────────────────────────────────
async function applyMatchResult(salaId, winner, communityId, players) {
  await supabase.from('lobbies').update({ status:'completed', winner, ended_at: new Date().toISOString() }).eq('id', salaId)
  for (const p of players) {
    const won = p.team === winner, delta = won ? 35 : -10
    const { data: ex } = await supabase.from('ranking').select('id,points,wins,losses').eq('community_id', communityId).eq('user_id', p.user_id).single()
    if (ex) {
      await supabase.from('ranking').update({ points: Math.max(0, ex.points+delta), wins: ex.wins+(won?1:0), losses: ex.losses+(won?0:1) }).eq('id', ex.id)
    } else {
      await supabase.from('ranking').insert({ community_id: communityId, user_id: p.user_id, points: Math.max(0,1000+delta), wins: won?1:0, losses: won?0:1, season: 1 })
    }
  }
  const { data: all } = await supabase.from('ranking').select('id,points').eq('community_id', communityId).order('points', { ascending:false })
  if (all) for (let i=0; i<all.length; i++) await supabase.from('ranking').update({ position: i+1 }).eq('id', all[i].id)
}

// ─── Health check ─────────────────────────────────────────────────────────────
app.get('/health', (_, res) => res.json({ ok: true, ts: new Date().toISOString() }))

app.listen(PORT, () => console.log(`[API] Corriendo en puerto ${PORT}`))
