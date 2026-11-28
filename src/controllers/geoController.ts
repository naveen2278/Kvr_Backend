import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { INDIA_DISTRICTS } from '../utils/indiaDistricts';

/**
 * Dependent location data for Role Management forms.
 *   Country  -> State    : country-state-city dataset (loaded server-side)
 *   State    -> District : curated district lists where available, otherwise the
 *                          dataset's city list for that state
 *   District -> PIN code : India Post public directory (api.postalpincode.in), cached
 */

/** Loaded lazily so a missing `npm install` returns a clear API error instead of crashing the whole server. */
async function csc() {
  try {
    return await import('country-state-city');
  } catch {
    throw new Error('Location data package missing. Run "npm install" inside web/backend and restart the API.');
  }
}

function fail(res: Response, e: any) {
  return res.status(500).json({ success: false, message: e?.message || 'Location lookup failed' });
}

const PIN_CACHE = new Map<string, { at: number; data: PinOption[] }>();
const PIN_TTL_MS = 24 * 60 * 60 * 1000;

interface PinOption {
  pinCode: string;
  areas: string[];
}

export async function getCountries(_req: AuthRequest, res: Response) {
  try {
  const { Country } = await csc();
  const countries = Country.getAllCountries().map((c) => ({
    code: c.isoCode,
    name: c.name,
    phoneCode: c.phonecode,
  }));
  return res.json({ success: true, countries });
  } catch (e) {
    return fail(res, e);
  }
}

export async function getStates(req: AuthRequest, res: Response) {
  try {
  const { State } = await csc();
  const country = String(req.query.country || '').toUpperCase();
  if (!country) return res.status(400).json({ success: false, message: 'country is required' });
  const states = State.getStatesOfCountry(country).map((s) => ({ code: s.isoCode, name: s.name }));
  return res.json({ success: true, states });
  } catch (e) {
    return fail(res, e);
  }
}

export async function getDistricts(req: AuthRequest, res: Response) {
  try {
  const { City } = await csc();
  const country = String(req.query.country || '').toUpperCase();
  const state = String(req.query.state || '').toUpperCase();
  if (!country || !state) {
    return res.status(400).json({ success: false, message: 'country and state are required' });
  }

  let names: string[] | undefined;
  let source = 'dataset';
  if (country === 'IN' && INDIA_DISTRICTS[state]) {
    names = INDIA_DISTRICTS[state];
    source = 'curated';
  }
  if (!names) {
    names = City.getCitiesOfState(country, state).map((c) => c.name);
  }
  const unique = Array.from(new Set(names)).sort((a, b) => a.localeCompare(b));
  return res.json({ success: true, source, districts: unique.map((name) => ({ name })) });
  } catch (e) {
    return fail(res, e);
  }
}

async function fetchPostOffices(district: string): Promise<any[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);
  try {
    const r = await fetch(`https://api.postalpincode.in/postoffice/${encodeURIComponent(district)}`, {
      signal: controller.signal,
    });
    const body: any = await r.json();
    const first = Array.isArray(body) ? body[0] : null;
    return first && first.Status === 'Success' && Array.isArray(first.PostOffice) ? first.PostOffice : [];
  } finally {
    clearTimeout(timer);
  }
}

export async function getPinCodes(req: AuthRequest, res: Response) {
  const district = String(req.query.district || '').trim();
  const state = String(req.query.state || '').trim().toLowerCase();
  if (!district) return res.status(400).json({ success: false, message: 'district is required' });

  const key = `${district.toLowerCase()}|${state}`;
  const cached = PIN_CACHE.get(key);
  if (cached && Date.now() - cached.at < PIN_TTL_MS) {
    return res.json({ success: true, source: 'cache', pinCodes: cached.data });
  }

  try {
    const offices = await fetchPostOffices(district);
    const grouped = new Map<string, Set<string>>();
    for (const o of offices) {
      if (state && String(o.State || '').toLowerCase() !== state) continue;
      const pin = String(o.Pincode || '');
      if (!/^\d{6}$/.test(pin)) continue;
      if (!grouped.has(pin)) grouped.set(pin, new Set());
      grouped.get(pin)!.add(String(o.Name));
    }
    const data: PinOption[] = Array.from(grouped.entries())
      .map(([pinCode, areas]) => ({ pinCode, areas: Array.from(areas).sort() }))
      .sort((a, b) => a.pinCode.localeCompare(b.pinCode));
    if (data.length) PIN_CACHE.set(key, { at: Date.now(), data });
    return res.json({ success: true, source: 'indiapost', pinCodes: data });
  } catch {
    // Lookup service unreachable: let the client fall back to manual (validated) entry.
    return res.json({ success: true, source: 'unavailable', manualEntry: true, pinCodes: [] });
  }
}
