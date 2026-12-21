// Welcome ideas for a new game. Every idea uses a device; same list and wording as the phone app.
export interface StudioIdea {
  id: string
  zh: string
  en: string
  // Capabilities the user must have for the idea to match.
  needs: string[]
  // All capabilities the idea uses; more of them owned ranks the idea higher.
  uses: string[]
}

export const STUDIO_IDEAS: StudioIdea[] = [
  { id: 'bird', needs: ['sphincterPressure'], uses: ['sphincterPressure', 'strength'],
    zh: '做一个小鸟穿越山谷的游戏，用压力控制飞行高度，撞墙时电机震一下',
    en: 'Make a bird fly through a valley: pressure sets the height, and the motor buzzes when it hits a wall' },
  { id: 'rhythm', needs: ['buttonInput'], uses: ['buttonInput', 'strength'],
    zh: '做一个节奏游戏，用设备按键跟节拍，命中时电机震一下',
    en: 'Make a rhythm game: tap the device button on the beat, and the motor buzzes on each hit' },
  { id: 'reaction', needs: ['buttonInput', 'shock'], uses: ['buttonInput', 'shock'],
    zh: '做一个反应测试，绿灯亮时按键，抢跑就电击惩罚一下',
    en: 'Make a reaction test: press the button when the light turns green, and a jump start gets a shock' },
  { id: 'heart', needs: ['heartRate'], uses: ['heartRate'],
    zh: '做一个心率挑战，60 秒内把心率稳在目标区间，越稳分越高',
    en: 'Make a heart rate challenge: keep it in the target zone for 60 seconds, steadier scores higher' },
  { id: 'distance', needs: ['distance'], uses: ['distance'],
    zh: '做一个躲避游戏，用距离传感器控制角色，靠近或远离来躲开障碍',
    en: 'Make a dodging game: move closer to or away from the distance sensor to steer past obstacles' },
  { id: 'weight', needs: ['weight'], uses: ['weight'],
    zh: '做一个称重挑战，往秤上加水到目标重量，误差越小分越高',
    en: 'Make a weighing challenge: add water to the scale until it hits the target, closer scores higher' },
  { id: 'tiptoe', needs: ['tiptoePressure'], uses: ['tiptoePressure'],
    zh: '做一个踮脚坚持游戏，脚跟落下就扣分，坚持越久分越高',
    en: 'Make a tiptoe endurance game: lose points when your heels drop, last longer to score more' },
  { id: 'vibe', needs: ['strength'], uses: ['strength'],
    zh: '做一个震动猜节奏游戏，电机按不同节奏震动，在屏幕上选出是哪一种',
    en: 'Make a vibration guessing game: the motor plays a pattern, pick which one it was on screen' },
]

// Shown when nothing matches, and used to fill up to three.
const GENERIC = ['bird', 'rhythm']
const MAX = 3

// Up to three ideas the user's devices can play, ranked by how many used capabilities they own
// (ties keep list order), then filled with the generic button and pressure ideas.
export function pickIdeas(devices: { capabilities?: string[] }[] = []): StudioIdea[] {
  const owned = new Set(devices.flatMap(d => d.capabilities ?? []))
  const covered = (idea: StudioIdea) => idea.uses.filter(c => owned.has(c)).length
  const picked = STUDIO_IDEAS
    .filter(idea => idea.needs.every(c => owned.has(c)))
    .map((idea, order) => ({ idea, order, score: covered(idea) }))
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, MAX)
    .map(row => row.idea)
  for (const id of GENERIC) {
    if (picked.length >= MAX) break
    if (!picked.some(idea => idea.id === id)) picked.push(STUDIO_IDEAS.find(idea => idea.id === id)!)
  }
  return picked
}
