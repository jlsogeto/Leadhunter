const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');

const app = express();
const PORT = process.env.PORT || 3000;
const GROQ_API_KEY = process.env.GROQ_API_KEY;

app.use(cors());
app.use(express.json());

// ─── Health check ───────────────────────────────────────────────
app.get('/', (req, res) => {
  res.json({ status: 'LeadHunter API running', version: '1.0.0' });
});

// ─── Main leads endpoint ─────────────────────────────────────────
app.get('/leads', async (req, res) => {
  const { businessType, location, yourService } = req.query;

  if (!businessType || !location || !yourService) {
    return res.status(400).json({ error: 'Missing required fields: businessType, location, yourService' });
  }

  try {
    console.log(`[LeadHunter] Searching for "${businessType}" in "${location}"`);

    // Step 1: Get coordinates for location
    const coords = await geocodeLocation(location);
    if (!coords) {
      return res.status(404).json({ error: `Could not find location: ${location}` });
    }

    console.log(`[LeadHunter] Coords: ${coords.lat}, ${coords.lon}`);

    // Step 2: Query OpenStreetMap for businesses
    const rawBusinesses = await queryOSM(businessType, coords);
    console.log(`[LeadHunter] Found ${rawBusinesses.length} raw businesses`);

    if (rawBusinesses.length === 0) {
      return res.status(404).json({ error: `No businesses found for "${businessType}" in "${location}". Try a broader term like "restaurant" or "shop".` });
    }

    // Step 3: Clean and format businesses
    const businesses = rawBusinesses
      .filter(b => b.tags && b.tags.name)
      .slice(0, 8)
      .map(b => ({
        name: b.tags.name,
        address: formatAddress(b.tags),
        phone: b.tags.phone || b.tags['contact:phone'] || null,
        email: b.tags.email || b.tags['contact:email'] || null,
        website: b.tags.website || b.tags['contact:website'] || null,
        category: b.tags.amenity || b.tags.shop || b.tags.leisure || b.tags.tourism || businessType,
        lat: b.lat || (b.center && b.center.lat),
        lon: b.lon || (b.center && b.center.lon),
      }));

    // Step 4: Generate outreach messages with Groq
    const leadsWithOutreach = await generateOutreach(businesses, yourService, location);

    res.json({
      success: true,
      count: leadsWithOutreach.length,
      location,
      businessType,
      leads: leadsWithOutreach
    });

  } catch (err) {
    console.error('[LeadHunter] Error:', err.message);
    res.status(500).json({ error: 'Internal server error: ' + err.message });
  }
});

// ─── Geocode location name → lat/lon ─────────────────────────────
async function geocodeLocation(location) {
  const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(location)}&format=json&limit=1`;
  const response = await fetch(url, {
    headers: { 'User-Agent': 'LeadHunter/1.0 (lead generation tool)' }
  });
  const data = await response.json();
  if (!data || data.length === 0) return null;
  return { lat: parseFloat(data[0].lat), lon: parseFloat(data[0].lon) };
}

// ─── Query OpenStreetMap Overpass API ─────────────────────────────
async function queryOSM(businessType, coords) {
  const radius = 3000; // 3km radius
  const { lat, lon } = coords;

  // Map common business types to OSM tags
  const osmTag = mapToOSMTag(businessType);

  const query = `
    [out:json][timeout:25];
    (
      node[${osmTag}](around:${radius},${lat},${lon});
      way[${osmTag}](around:${radius},${lat},${lon});
    );
    out body center;
  `;

  const response = await fetch('https://overpass-api.de/api/interpreter', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `data=${encodeURIComponent(query)}`
  });

  const data = await response.json();
  return data.elements || [];
}

// ─── Map business type to OSM tag ────────────────────────────────
function mapToOSMTag(businessType) {
  const type = businessType.toLowerCase();

  const tagMap = {
    // Food & drink
    restaurant: 'amenity=restaurant',
    cafe: 'amenity=cafe',
    coffee: 'amenity=cafe',
    bar: 'amenity=bar',
    pub: 'amenity=pub',
    bakery: 'shop=bakery',
    pizza: 'amenity=fast_food',
    // Health
    dentist: 'amenity=dentist',
    doctor: 'amenity=doctors',
    pharmacy: 'amenity=pharmacy',
    gym: 'leisure=fitness_centre',
    // Services
    salon: 'shop=hairdresser',
    hairdresser: 'shop=hairdresser',
    barbershop: 'shop=hairdresser',
    laundry: 'shop=laundry',
    // Retail
    supermarket: 'shop=supermarket',
    bookshop: 'shop=books',
    florist: 'shop=florist',
    // Auto
    garage: 'shop=car_repair',
    mechanic: 'shop=car_repair',
    carwash: 'amenity=car_wash',
    // Accommodation
    hotel: 'tourism=hotel',
    hostel: 'tourism=hostel',
    // Finance
    bank: 'amenity=bank',
  };

  // Check direct matches
  for (const [key, tag] of Object.entries(tagMap)) {
    if (type.includes(key)) return tag;
  }

  // Default fallback — search by name
  return `name~"${businessType}",i`;
}

// ─── Format address from OSM tags ────────────────────────────────
function formatAddress(tags) {
  const parts = [
    tags['addr:housenumber'],
    tags['addr:street'],
    tags['addr:city'],
    tags['addr:postcode'],
  ].filter(Boolean);

  return parts.length > 0 ? parts.join(', ') : 'Address not listed';
}

// ─── Generate outreach messages via Groq ─────────────────────────
async function generateOutreach(businesses, yourService, location) {
  if (!GROQ_API_KEY) {
    return businesses.map(b => ({ ...b, outreach: 'Add your GROQ_API_KEY to generate personalised outreach messages.' }));
  }

  const businessList = businesses.map((b, i) =>
    `${i + 1}. ${b.name} (${b.category}) — ${b.address}`
  ).join('\n');

  const prompt = `You are a cold outreach copywriter. Write a SHORT personalised cold outreach email for each business below. The sender offers "${yourService}" services in ${location}.

Businesses:
${businessList}

Rules:
- 3-4 sentences max per message
- Sound human, not corporate or AI-generated
- Reference their specific business type
- End with a soft call to action
- No subject line needed

Return ONLY a JSON array with objects containing "index" (1-based) and "outreach" (the message). No markdown, no backticks, just raw JSON.`;

  try {
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${GROQ_API_KEY}`
      },
      body: JSON.stringify({
        model: 'llama-3.3-70b-versatile',
        max_tokens: 1000,
        temperature: 0.7,
        messages: [
          {
            role: 'system',
            content: 'You are a cold outreach copywriter. Always respond with raw JSON only — no markdown, no backticks, no explanation.'
          },
          {
            role: 'user',
            content: prompt
          }
        ]
      })
    });

    const data = await response.json();

    if (data.error) throw new Error(data.error.message);

    const raw = data.choices[0].message.content.trim();
    const cleaned = raw.replace(/```json|```/g, '').trim();

    const arrayStart = cleaned.indexOf('[');
    const arrayEnd = cleaned.lastIndexOf(']');
    const messages = JSON.parse(cleaned.substring(arrayStart, arrayEnd + 1));

    return businesses.map((b, i) => {
      const match = messages.find(m => m.index === i + 1);
      return { ...b, outreach: match ? match.outreach : 'Could not generate message.' };
    });

  } catch (err) {
    console.error('[LeadHunter] Outreach generation failed:', err.message);
    return businesses.map(b => ({ ...b, outreach: 'Message generation failed. Check your GROQ_API_KEY.' }));
  }
}

app.listen(PORT, () => {
  console.log(`LeadHunter API running on port ${PORT}`);
});
