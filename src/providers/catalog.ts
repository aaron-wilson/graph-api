import { citySchema, type Place, type PlacesProvider } from "./port.js";

/**
 * Wander's own places source: a small hand-picked list of well-known landmarks for major
 * cities. It needs no network, so it answers instantly and never rate-limits. Cities outside
 * the list get no places, and the planner works from interests and weather alone.
 */
interface Entry {
  aliases: string[];
  places: [name: string, category: string][];
}
const catalog: Entry[] = [
  {
    aliases: ["lisbon", "lisboa"],
    places: [
      ["Belém Tower", "monument"],
      ["Jerónimos Monastery", "monument"],
      ["São Jorge Castle", "castle"],
      ["National Tile Museum", "museum"],
      ["Lisbon Oceanarium", "aquarium"],
    ],
  },
  {
    aliases: ["porto", "oporto"],
    places: [
      ["Livraria Lello", "landmark"],
      ["Dom Luís I Bridge", "landmark"],
      ["Clérigos Tower", "viewpoint"],
      ["Ribeira", "neighborhood"],
      ["Serralves Museum", "museum"],
    ],
  },
  {
    aliases: ["paris"],
    places: [
      ["Eiffel Tower", "landmark"],
      ["Louvre Museum", "museum"],
      ["Musée d'Orsay", "museum"],
      ["Sacré-Cœur Basilica", "landmark"],
      ["Luxembourg Gardens", "park"],
    ],
  },
  {
    aliases: ["london"],
    places: [
      ["British Museum", "museum"],
      ["Tower of London", "castle"],
      ["Tate Modern", "museum"],
      ["Hyde Park", "park"],
      ["Borough Market", "market"],
    ],
  },
  {
    aliases: ["rome", "roma"],
    places: [
      ["Colosseum", "monument"],
      ["Pantheon", "monument"],
      ["Vatican Museums", "museum"],
      ["Trevi Fountain", "landmark"],
      ["Borghese Gallery", "museum"],
    ],
  },
  {
    aliases: ["barcelona"],
    places: [
      ["Sagrada Família", "landmark"],
      ["Park Güell", "park"],
      ["Casa Batlló", "landmark"],
      ["La Boqueria", "market"],
      ["Gothic Quarter", "neighborhood"],
    ],
  },
  {
    aliases: ["madrid"],
    places: [
      ["Prado Museum", "museum"],
      ["Retiro Park", "park"],
      ["Royal Palace of Madrid", "landmark"],
      ["Reina Sofía Museum", "museum"],
      ["Mercado de San Miguel", "market"],
    ],
  },
  {
    aliases: ["berlin"],
    places: [
      ["Brandenburg Gate", "monument"],
      ["Museum Island", "museum"],
      ["East Side Gallery", "landmark"],
      ["Reichstag Building", "landmark"],
      ["Tiergarten", "park"],
    ],
  },
  {
    aliases: ["amsterdam"],
    places: [
      ["Rijksmuseum", "museum"],
      ["Van Gogh Museum", "museum"],
      ["Anne Frank House", "museum"],
      ["Vondelpark", "park"],
      ["Jordaan", "neighborhood"],
    ],
  },
  {
    aliases: ["prague", "praha"],
    places: [
      ["Charles Bridge", "landmark"],
      ["Prague Castle", "castle"],
      ["Old Town Square", "landmark"],
      ["Petřín Hill", "viewpoint"],
      ["Vyšehrad", "castle"],
    ],
  },
  {
    aliases: ["vienna", "wien"],
    places: [
      ["Schönbrunn Palace", "landmark"],
      ["St. Stephen's Cathedral", "landmark"],
      ["Belvedere", "museum"],
      ["Kunsthistorisches Museum", "museum"],
      ["Naschmarkt", "market"],
    ],
  },
  {
    aliases: ["new york", "new york city", "nyc"],
    places: [
      ["Central Park", "park"],
      ["The Metropolitan Museum of Art", "museum"],
      ["Statue of Liberty", "monument"],
      ["Brooklyn Bridge", "landmark"],
      ["The High Line", "park"],
    ],
  },
  {
    aliases: ["tokyo"],
    places: [
      ["Sensō-ji", "landmark"],
      ["Meiji Jingu", "landmark"],
      ["Tsukiji Outer Market", "market"],
      ["Shinjuku Gyoen", "park"],
      ["Tokyo National Museum", "museum"],
    ],
  },
  {
    aliases: ["kyoto"],
    places: [
      ["Fushimi Inari Taisha", "landmark"],
      ["Kinkaku-ji", "landmark"],
      ["Kiyomizu-dera", "landmark"],
      ["Arashiyama Bamboo Grove", "park"],
      ["Nishiki Market", "market"],
    ],
  },
  {
    aliases: ["sydney"],
    places: [
      ["Sydney Opera House", "landmark"],
      ["Royal Botanic Garden Sydney", "park"],
      ["Bondi Beach", "beach"],
      ["Taronga Zoo", "zoo"],
      ["The Rocks", "neighborhood"],
    ],
  },
];

/** Lowercase, accents removed and spaces collapsed, so "Lisboa " finds "lisboa". */
const normalized = (value: string) =>
  value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
const byAlias = new Map<string, Place[]>(
  catalog.flatMap(({ aliases, places }) =>
    aliases.map((alias) => [alias, places.map(([name, category]) => ({ name, category }))])
  )
);

export const catalogPlaces: PlacesProvider = {
  async find(city) {
    return byAlias.get(normalized(citySchema.parse(city))) ?? [];
  },
};
