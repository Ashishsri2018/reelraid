/**
 * Demo catalog: open-licensed films and series, every stream verified H.264/AAC MP4 or
 * multi-bitrate HLS so the site plays out of the box with no external API keys.
 * Sources: archive.org (Blender Foundation / Pioneer One open releases) and
 * demo.unified-streaming.com (Tears of Steel HLS reference stream).
 */

function archive(item, ...segments) {
  return `https://archive.org/download/${item}/${segments.map(encodeURIComponent).join('/')}`;
}

const STREAMS = {
  bbb: {
    label: 'MP4 · 360p',
    quality: '360p',
    kind: 'mp4',
    url: archive('BigBuckBunny_124', 'Content', 'big_buck_bunny_720p_surround.mp4'),
  },
  sintelHd: {
    label: 'MP4 · 872p',
    quality: '872p',
    kind: 'mp4',
    url: archive('Sintel', 'sintel-2048-stereo.mp4'),
  },
  sintelSd: {
    label: 'MP4 · 240p',
    quality: '240p',
    kind: 'mp4',
    url: archive('Sintel', 'sintel-2048-stereo_512kb.mp4'),
  },
  ed: {
    label: 'MP4 · 360p',
    quality: '360p',
    kind: 'mp4',
    url: archive('ElephantsDream', 'ed_1024.mp4'),
  },
  tosHls: {
    label: 'HLS · Adaptive',
    quality: 'Auto',
    kind: 'hls',
    url: 'https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.m3u8',
  },
  tosMp4: {
    label: 'MP4 · 360p',
    quality: '360p',
    kind: 'mp4',
    url: archive('Tears-of-Steel', 'tears_of_steel_720p.mp4'),
  },
  cosmos: {
    label: 'MP4 · 804p',
    quality: '804p',
    kind: 'mp4',
    url: archive('CosmosLaundromatFirstCycle', 'Cosmos Laundromat - First Cycle (1080p).mp4'),
  },
  sprite: {
    label: 'MP4 · 804p',
    quality: '804p',
    kind: 'mp4',
    url: archive('sprite-fright', 'Sprite Fright - Open Movie by Blender Studio-804p.mp4'),
  },
  agent: {
    label: 'MP4 · 1080p',
    quality: '1080p',
    kind: 'mp4',
    url: archive('agent327operationbarbershop', 'agent327-1080.mp4'),
  },
  coffee: {
    label: 'MP4 · 536p',
    quality: '536p',
    kind: 'mp4',
    url: archive('coffee-run', 'Coffee Run.mp4'),
  },
  pioneer1: {
    label: 'MP4 · 480p',
    quality: '480p',
    kind: 'mp4',
    url: archive('pioneer-one', 'data', 'season 1', '01.mp4'),
  },
  pioneer2: {
    label: 'MP4 · 480p',
    quality: '480p',
    kind: 'mp4',
    url: archive('pioneer-one', 'data', 'season 1', '02.mp4'),
  },
  llamaDrama: {
    label: 'MP4 · 1080p',
    quality: '1080p',
    kind: 'mp4',
    url: archive('Caminandes1LlamaDrama', '01_llama_drama_1080p.mp4'),
  },
  granDillama: {
    label: 'MP4 · 1080p',
    quality: '1080p',
    kind: 'mp4',
    url: archive('Caminandes2GranDillama', '02_gran_dillama_1080p.mp4'),
  },
  llamigos: {
    label: 'MP4 · 1080p',
    quality: '1080p',
    kind: 'mp4',
    url: archive('CaminandesLlamigos', 'Caminandes_ Llamigos-1080p.mp4'),
  },
};

export const DEMO_PROVIDER_ID = 'demo';

export const DEMO_TITLES = [
  {
    key: 'big-buck-bunny',
    slug: 'big-buck-bunny-2008',
    type: 'movie',
    title: 'Big Buck Bunny',
    tagline: 'A big rabbit. Three small bullies. One very elaborate lesson.',
    overview:
      'A gentle giant rabbit wakes up to a forest full of bullies and decides to teach three rodents a lesson with a series of increasingly elaborate traps.',
    releaseDate: '2008-05-10',
    runtime: 10,
    rating: 8.1,
    votes: 2140,
    genres: ['Animation', 'Comedy', 'Family'],
    popularity: 96,
    streams: [STREAMS.bbb],
  },
  {
    key: 'sintel',
    slug: 'sintel-2010',
    type: 'movie',
    title: 'Sintel',
    tagline: 'She went looking for a dragon. She found the price of the search.',
    overview:
      'A lone huntress crosses frozen wastes in search of the dragon hatchling she raised and lost, only to find the cost of her search written in the snow.',
    releaseDate: '2010-09-27',
    runtime: 15,
    rating: 8.2,
    votes: 3980,
    genres: ['Animation', 'Fantasy', 'Adventure'],
    popularity: 92,
    streams: [STREAMS.sintelHd, STREAMS.sintelSd],
  },
  {
    key: 'elephants-dream',
    slug: 'elephants-dream-2006',
    type: 'movie',
    title: 'Elephants Dream',
    tagline: 'The machine is real. The question is who built whom.',
    overview:
      'Two strangers share a vast mechanical contraption that rearranges itself around them. One wants to reach the center; the other insists it is safer to keep the machine running.',
    releaseDate: '2006-03-24',
    runtime: 11,
    rating: 7.8,
    votes: 1520,
    genres: ['Animation', 'Science Fiction', 'Fantasy'],
    popularity: 74,
    streams: [STREAMS.ed],
  },
  {
    key: 'tears-of-steel',
    slug: 'tears-of-steel-2012',
    type: 'movie',
    title: 'Tears of Steel',
    tagline: 'One mistake. One last chance to unmake it.',
    overview:
      'In a ruined Amsterdam of the near future, a group of veterans and scientists attempt to rewrite a past mistake, with a lone android and a very stubborn memory standing in the way.',
    releaseDate: '2012-09-26',
    runtime: 12,
    rating: 7.5,
    votes: 3110,
    genres: ['Science Fiction', 'Action', 'Drama'],
    popularity: 90,
    streams: [STREAMS.tosHls, STREAMS.tosMp4],
  },
  {
    key: 'cosmos-laundromat',
    slug: 'cosmos-laundromat-first-cycle-2015',
    type: 'movie',
    title: 'Cosmos Laundromat: First Cycle',
    tagline: 'A sheep, a salesman, and an offer too good to run twice.',
    overview:
      'A suicidal sheep on a remote island meets a salesman who promises him the life of his dreams — then makes the mistake of running the offer twice.',
    releaseDate: '2015-08-20',
    runtime: 12,
    rating: 7.9,
    votes: 1290,
    genres: ['Animation', 'Comedy', 'Drama'],
    popularity: 81,
    streams: [STREAMS.cosmos],
  },
  {
    key: 'sprite-fright',
    slug: 'sprite-fright-2021',
    type: 'movie',
    title: 'Sprite Fright',
    tagline: 'The forest is adorable. That is the problem.',
    overview:
      'A group of teenagers on a forest weekend learn that the cute glowing creatures of the woods have a much older, far less friendly rulebook than their tour guide suggested.',
    releaseDate: '2021-10-28',
    runtime: 10,
    rating: 7.4,
    votes: 1870,
    genres: ['Animation', 'Horror', 'Comedy'],
    popularity: 86,
    streams: [STREAMS.sprite],
  },
  {
    key: 'agent-327',
    slug: 'agent-327-operation-barbershop-2017',
    type: 'movie',
    title: 'Agent 327: Operation Barbershop',
    tagline: 'A haircut, a lead, and a seriously overbooked barbershop.',
    overview:
      'Dutch secret agent Agent 327 drops into a quiet barbershop for a haircut and a lead, and gets a great deal more of both than he bargained for.',
    releaseDate: '2017-05-15',
    runtime: 4,
    rating: 7.2,
    votes: 980,
    genres: ['Animation', 'Action', 'Comedy'],
    popularity: 70,
    streams: [STREAMS.agent],
  },
  {
    key: 'coffee-run',
    slug: 'coffee-run-2020',
    type: 'movie',
    title: 'Coffee Run',
    tagline: 'She runs on coffee. All the way down to the last drop.',
    overview:
      'A woman runs — literally — on a cup of coffee, burning through every drop of fuel it gives her and every memory it drags along in its wake.',
    releaseDate: '2020-11-12',
    runtime: 3,
    rating: 6.9,
    votes: 640,
    genres: ['Animation', 'Drama', 'Comedy'],
    popularity: 66,
    streams: [STREAMS.coffee],
  },
  {
    key: 'pioneer-one',
    slug: 'pioneer-one-2011',
    type: 'series',
    title: 'Pioneer One',
    tagline: 'He says he was born on Mars. The cover-up is older than the crash.',
    overview:
      'When a capsule crashes on the US–Canada border, the man inside claims he was born on Mars. A disgraced journalist and a small-town sheriff get pulled into a cover-up that is already far older than the crash.',
    releaseDate: '2011-03-16',
    runtime: 35,
    rating: 7.6,
    votes: 540,
    genres: ['Science Fiction', 'Drama', 'Mystery'],
    popularity: 88,
    episodes: [
      {
        season: 1,
        episode: 1,
        name: 'Earthfall',
        overview:
          'A fiery object streaks over the border. The first person on scene finds a capsule, a survivor, and a lie he is asked to believe about where the visitor came from.',
        airDate: '2011-03-16',
        runtime: 31,
        streams: [STREAMS.pioneer1],
      },
      {
        season: 1,
        episode: 2,
        name: 'The Man from Mars',
        overview:
          'The stranger is moved to a safe house while the story spreads, and the first version of the truth starts to crack.',
        airDate: '2011-04-11',
        runtime: 38,
        streams: [STREAMS.pioneer2],
      },
    ],
  },
  {
    key: 'caminandes',
    slug: 'caminandes-2013',
    type: 'series',
    title: 'Caminandes',
    tagline: 'One llama. The entire Patagonian outdoors against him.',
    overview:
      'A stubborn llama named Koro faces fences, traffic and winter itself in a series of short animated comedies set in Patagonia. Every episode is a new, very small, very determined adventure.',
    releaseDate: '2013-11-01',
    runtime: 3,
    rating: 7.5,
    votes: 420,
    genres: ['Animation', 'Comedy', 'Family'],
    popularity: 78,
    episodes: [
      {
        season: 1,
        episode: 1,
        name: 'Llama Drama',
        overview:
          'A llama spies a tempting red fruit across the road, and nothing so silly as traffic is going to keep him from it.',
        airDate: '2013-11-01',
        runtime: 2,
        streams: [STREAMS.llamaDrama],
      },
      {
        season: 1,
        episode: 2,
        name: 'Gran Dillama',
        overview:
          'In the Patagonian winter, one very hungry llama discovers that a fence is only the first obstacle between him and the green grass on the other side.',
        airDate: '2013-12-18',
        runtime: 2,
        streams: [STREAMS.granDillama],
      },
      {
        season: 1,
        episode: 3,
        name: 'Llamigos',
        overview:
          'A freezing llama finds a suspiciously warm-looking penguin and decides they are best friends now — whether the penguin agrees or not.',
        airDate: '2016-02-04',
        runtime: 3,
        streams: [STREAMS.llamigos],
      },
    ],
  },
];

/** Returns the trusted, hand-verified demo streams for a title (or one episode of a series). */
export function demoStreams(titleId, season, episode) {
  const key = String(titleId).replace(/^demo:/, '');
  const entry = DEMO_TITLES.find((t) => t.key === key);
  if (!entry) return [];
  if (entry.type === 'movie') return entry.streams || [];
  const ep = (entry.episodes || []).find((e) => e.season === season && e.episode === episode);
  return ep ? ep.streams || [] : [];
}
