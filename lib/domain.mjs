// 居民区声学见证：纯领域核心，不接触 IO，同一份来件集合无论到达顺序都得到同一结论。
//
// 时钟口径（见 README）：sound.span 是设备本地演练时标；clock.offset=[lo,hi] 表示
// 基准参考时 t 与本地时 ℓ 的关系 t ∈ [ℓ+lo, ℓ+hi]。
// 因此本地 span [a,b] 换算到参考时的“可能区间”为 [a+lo, b+hi]；只有 lo=hi=0 时才是确定时刻。

export const STREAMS = [
  'sound', 'clock', 'look', 'windows', 'deliveries',
  'requests', 'acousticSites', 'approvals',
];

// 同一事实在重发、场控台恢复通信后必须只算一次：自然键含旧站 boot 代次，
// 旧站重启后复用的同秒编号不会与上代次混淆。
export function naturalKey(stream, record) {
  switch (stream) {
    case 'sound':
      return `sound:${record.unit}/${record.boot}/${record.id}`;
    case 'clock':
      return `clock:${record.unit}/${record.boot}`;
    case 'look':
      return `look:${record.id}`;
    case 'windows':
      return `window:${record.zone}`;
    case 'deliveries':
      return `delivery:${record.id}`;
    case 'requests':
      return `request:${record.id}`;
    case 'acousticSites':
      return `site:${record.zone}/${record.stand}`;
    case 'approvals':
      return `approval:${record.id}`;
    default:
      return `${stream}:${record.id ?? JSON.stringify(record)}`;
  }
}

export function overlap(a, b) {
  return a.min <= b.max && b.min <= a.max;
}

export function definiteContains(windowSpan, interval) {
  return interval.min >= windowSpan[0] && interval.max <= windowSpan[1];
}

// 本地 span + 该 boot 代次的 offset → 参考时可能区间；缺时钟资料则不可换算。
export function resolveInterval(sound, clockEntry) {
  if (!clockEntry) return null;
  const [lo, hi] = clockEntry.offset;
  const [a, b] = sound.span;
  return { min: a + lo, max: b + hi };
}

function indexRecords(entries) {
  const index = Object.fromEntries(STREAMS.map((stream) => [stream, new Map()]));
  for (const { stream, record } of entries) {
    if (!index[stream]) index[stream] = new Map();
    index[stream].set(naturalKey(stream, record), record);
  }
  return index;
}

function aliasGroupKey(site) {
  return [...site.aliases].sort().join('|');
}

// 评估单个声音样本能证明什么；返回候选/确认归属、叠加背景与全部保留理由。
function evaluateSound(sound, ctx) {
  const { clocks, sitesByTimebase, actuals, backgrounds, sounds, aliasGroups } = ctx;
  const clockEntry = clocks.get(`${sound.unit}/${sound.boot}`);
  const site = sitesByTimebase.get(`${sound.unit}-${sound.boot}`);
  const interval = resolveInterval(sound, clockEntry);
  const result = {
    soundId: sound.id,
    unit: sound.unit,
    boot: sound.boot,
    zone: site?.zone ?? null,
    stand: site?.stand ?? null,
    timebase: site?.timebase ?? `${sound.unit}-${sound.boot}`,
    interval,
    status: 'unresolved',
    actualId: null,
    reasons: [],
    overlaidBackgrounds: [],
    evidence: ['sound:' + sound.id],
  };
  if (!clockEntry) {
    result.reasons.push('缺少该观测代次的时钟换算资料，时标不可信');
  }
  if (!site) {
    result.reasons.push('找不到承载该时基的观察站，无法对应街区');
    return result;
  }
  if (!interval) return result;

  // 同区背景独立保留：背景与演示不是二选一，可能区间相交即登记为叠加证据。
  for (const bg of backgrounds) {
    if (bg.zone !== site.zone) continue;
    const bgPoint = bg.at ?? null;
    const touches = bgPoint !== null
      ? interval.min <= bgPoint && bgPoint <= interval.max
      : overlap(interval, { min: bg.span[0], max: bg.span[1] });
    if (touches) {
      result.overlaidBackgrounds.push(bg.id);
      result.evidence.push('look:' + bg.id);
    }
  }
  result.overlaidBackgrounds.sort();
  result.evidence.sort();

  // 候选实际开演：场控 actual 来件的方向须是该站 aliases 能见到的场区，且时刻落在可能区间内。
  const candidateActuals = actuals.filter((actual) =>
    site.aliases.includes(actual.field) &&
    interval.min <= actual.at && actual.at <= interval.max)
    .sort((a, b) => a.id.localeCompare(b.id));

  if (candidateActuals.length === 0) {
    result.status = result.overlaidBackgrounds.length ? 'background-only' : 'unresolved';
    if (!result.overlaidBackgrounds.length) {
      result.reasons.push('可能区间内没有可对应的实际开演来件');
    }
    return result;
  }

  const chosen = candidateActuals[0];
  result.actualId = chosen.id;
  result.evidence.push('look:' + chosen.id, 'clock:' + `${sound.unit}/${sound.boot}`);
  result.status = 'candidate';

  if (candidateActuals.length > 1 && sound.unit === 'old') {
    result.reasons.push('旧站无方向，多个场控开演落在同一粗时标范围内，无法明确区分');
  }
  if (sound.unit === 'old' && (clockEntry.offset[0] !== 0 || clockEntry.offset[1] !== 0)) {
    result.reasons.push('旧站只有粗时标，换算范围未收敛，归属保留');
  }
  if (sound.unit === 'new') {
    if (sound.bearing !== chosen.field) {
      result.reasons.push(`新站方向 ${sound.bearing} 与场控场区 ${chosen.field} 不一致`);
    }
    if (clockEntry.offset[0] !== 0 || clockEntry.offset[1] !== 0) {
      result.reasons.push('新站校时后仍有偏离，须保留证明不足的候选归属');
    }
  }

  // 同组观察位（不同站共用 alias，且该组确有多个站）在时间上无法区分的同时峰：
  // 独立观察位即使 alias 同名也不算歧义；没有样本在场的站不构成歧义。
  const groupStands = aliasGroups.get(aliasGroupKey(site)) ?? [];
  const standsWithSamples = new Set(sounds.map((item) =>
    sitesByTimebase.get(`${item.unit}-${item.boot}`)).filter(Boolean));
  const ambiguousSiblings = groupStands.filter((stand) => standsWithSamples.has(stand)).length > 1
    ? sounds.filter((other) => {
      if (other.id === sound.id || other.unit === sound.unit && other.boot === sound.boot) return false;
      const otherSite = sitesByTimebase.get(`${other.unit}-${other.boot}`);
      if (!otherSite || !groupStands.includes(otherSite)) return false;
      const otherInterval = resolveInterval(other, clocks.get(`${other.unit}/${other.boot}`));
      return otherInterval && overlap(interval, otherInterval);
    })
    : [];
  if (ambiguousSiblings.length) {
    result.reasons.push(
      '同组观察位出现不可区分的同时峰：' + ambiguousSiblings.map((s) => s.id).sort().join(','));
  }

  const timeCertain = clockEntry.offset[0] === 0 && clockEntry.offset[1] === 0;
  const directionOk = sound.unit === 'old'
    ? candidateActuals.length === 1
    : sound.bearing === chosen.field;
  const canConfirm = timeCertain && directionOk && ambiguousSiblings.length === 0;
  result.status = canConfirm ? 'confirmed' : 'candidate';
  result.evidence = [...new Set(result.evidence)].sort();
  result.reasons = [...new Set(result.reasons)].sort();
  return result;
}

// 预约办理：两条可实行的现场安排都给出，供运营按现场口径择一执行。
function evaluateBookings(ctx) {
  const { requests, sitesByZone, aliasGroups, unoccupied, backgrounds, approvals, zoneReports } = ctx;
  const decisions = requests.map((request) => {
    const site = sitesByZone.get(request.zone);
    const independent = site && aliasGroups.get(aliasGroupKey(site)).length === 1;
    const base = {
      requestId: request.id,
      zone: request.zone,
      field: request.field,
      at: request.at,
      stand: site?.stand ?? null,
      independent: Boolean(independent),
    };
    if (independent) {
      const occupancy = unoccupied.some((look) => site.aliases.includes(look.field));
      const quiet = backgrounds.some((look) => look.zone === request.zone);
      return {
        ...base,
        decision: occupancy && quiet ? 'continue' : 'hold',
        reason: occupancy && quiet
          ? '独立观察位，且具备占用（unoccupied）与背景证据，隔街区独立场次先继续'
          : '独立观察位但占用或背景证据不足，暂缓',
      };
    }
    return {
      ...base,
      decision: 'disputed',
      reason: '路侧观察位与邻街共用同一组方向，须按北区争议安排处理',
    };
  });

  const v2 = approvals.find((approval) => approval.status === 'requested');
  const narrow = approvals.find((approval) => approval.kind === 'narrow-window-agreed');

  // 安排甲：保留原许可窗口、推迟会混响的新申请，保留听测的联合可比性。
  const sortedDecisions = [...decisions]
    .sort((a, b) => a.requestId.localeCompare(b.requestId));
  const planA = {
    id: 'A',
    title: '保留原许可窗口，推迟混响新申请',
    decisions: sortedDecisions.map((decision) => {
      if (decision.decision !== 'disputed') return decision;
      return {
        ...decision,
        decision: 'deferred',
        reason: '原许可窗口保留，新申请与原许可共用观察位方向，推迟以保留听测联合可比性',
      };
    }),
    permitActions: [
      ...(v2 ? [{ approvalId: v2.id, action: 'deferred', reason: '新申请许可暂缓，避免同组方向混响' }] : []),
    ],
    followUps: [],
  };

  // 安排乙：按独立位先改约；居民端确认后以另一次窄范围补采替代未能证明的覆盖。
  const planB = {
    id: 'B',
    title: '按独立位先改约，窄范围补采替代未证明覆盖',
    decisions: sortedDecisions.map((decision) => {
      if (decision.decision !== 'disputed') return decision;
      const request = requests.find((item) => item.id === decision.requestId);
      const alternate = request.alternates?.find((field) =>
        [...aliasGroups.values()].some((stands) =>
          stands.length === 1 && stands[0].aliases.includes(field)));
      if (alternate) {
        return {
          ...decision,
          decision: 'rebooked',
          rebookTo: { field: alternate, at: request.at },
          reason: '改约到独立观察位，避开共用方向的不可区分峰',
        };
      }
      return {
        ...decision,
        decision: 'pending-resident-confirmation',
        reason: '无独立位可改，等待居民端确认后再办',
      };
    }),
    permitActions: [
      ...(v2 ? [{ approvalId: v2.id, action: 'superseded', reason: '由独立位改约与窄范围补采替代' }] : []),
    ],
    followUps: narrow ? [{
      appointmentId: narrow.id,
      zone: narrow.zone,
      kind: 'narrow-supplement',
      span: narrow.span,
      status: 'pending-resident-confirmation',
      replacesUnprovenCoverageOf: zoneReports
        .filter((report) => report.zone === narrow.zone && !report.coverageProven)
        .map((report) => report.zone),
      reason: '居民已同意窄观察窗，补采替代观察站未能证明的覆盖',
    }] : [],
  };

  return { decisions: sortedDecisions, plans: [planA, planB] };
}

// 折叠全部来件 → 可追溯快照。纯函数：输入集合相同则输出相同，与到达顺序无关。
export function reconcile(entries) {
  const index = indexRecords(entries);
  const list = (stream) => [...index[stream].values()];

  const clocks = new Map(list('clock').map((entry) => [`${entry.unit}/${entry.boot}`, entry]));
  const sites = list('acousticSites');
  const sitesByTimebase = new Map(sites.map((site) => [site.timebase, site]));
  const sitesByZone = new Map(sites.map((site) => [site.zone, site]));
  const aliasGroups = new Map();
  for (const site of sites) {
    const key = aliasGroupKey(site);
    if (!aliasGroups.has(key)) aliasGroups.set(key, []);
    aliasGroups.get(key).push(site);
  }

  const looks = list('look');
  const actuals = looks.filter((look) => look.kind === 'actual');
  const backgrounds = looks.filter((look) => look.kind === 'background');
  const unoccupied = looks.filter((look) => look.kind === 'unoccupied');
  const sounds = list('sound');
  const windows = list('windows');
  const deliveries = list('deliveries');
  const requests = list('requests');
  const approvals = list('approvals');

  const byId = (a, b) => String(a.soundId ?? a.lookId ?? a.id ?? a.zone ?? a.approvalId)
    .localeCompare(String(b.soundId ?? b.lookId ?? b.id ?? b.zone ?? b.approvalId));
  const evaluations = sounds.map((sound) =>
    evaluateSound(sound, { clocks, sitesByTimebase, actuals, backgrounds, sounds, aliasGroups }))
    .sort(byId);

  const zones = [...new Set([
    ...windows.map((window) => window.zone),
    ...sites.map((site) => site.zone),
    ...deliveries.map((delivery) => delivery.zone),
  ])].sort();

  const zoneReports = zones.map((zone) => {
    const window = windows.find((item) => item.zone === zone);
    const site = sitesByZone.get(zone);
    const zoneEvals = evaluations.filter((item) => item.zone === zone)
      .sort((a, b) => a.soundId.localeCompare(b.soundId));
    const confirmed = zoneEvals.filter((item) => item.status === 'confirmed');
    const candidates = zoneEvals.filter((item) => item.status === 'candidate');
    const inWindow = (evaluation) => window && evaluation.interval &&
      definiteContains(window.wanted, evaluation.interval);
    // 额度按窗内时间先后占用，不按标识字符串排序，保证与到达顺序无关且可解释。
    const confirmedInWindow = confirmed.filter(inWindow)
      .sort((a, b) => (a.interval.min - b.interval.min) || a.soundId.localeCompare(b.soundId));
    const limit = window?.maxEvents ?? Number.POSITIVE_INFINITY;
    const counted = confirmedInWindow.slice(0, limit);
    const quotaExceeded = [
      ...confirmed.filter((item) => !inWindow(item)),
      ...confirmedInWindow.slice(limit),
    ].map((item) => item.soundId).sort();
    const zoneDeliveries = deliveries.filter((delivery) => delivery.zone === zone);
    const supersededIds = new Set(zoneDeliveries
      .map((delivery) => delivery.supersedes)
      .filter(Boolean));
    const activeDeliveries = zoneDeliveries.filter((delivery) => !supersededIds.has(delivery.id));
    const zoneBackgrounds = backgrounds
      .filter((look) => look.zone === zone)
      .map((look) => ({
        lookId: look.id,
        source: look.source,
        at: look.at ?? null,
        span: look.span ?? null,
        arrivedLate: look.arrived != null &&
          look.arrived > (look.span ? look.span[1] : look.at),
        generation: site?.timebase ?? null,
        overlaidOn: evaluations
          .filter((evaluation) => evaluation.overlaidBackgrounds.includes(look.id))
          .map((evaluation) => evaluation.soundId).sort(),
      })).sort((a, b) => a.lookId.localeCompare(b.lookId));
    const blockingReasons = [...new Set(candidates.flatMap((item) => item.reasons))];
    if (!confirmed.length && zoneEvals.some((item) => item.actualId)) {
      blockingReasons.push('存在候选归属但无一条达到确认，居民观察窗覆盖未证明');
    }
    if (!zoneEvals.some((item) => item.actualId)) {
      blockingReasons.push('没有任何可对应实际开演的观察站证据');
    }
    // 场控实际开演、居民接收的服务范围、观察站能证明的内容：三件事分别可查验。
    const pillars = {
      fieldControl: {
        actualStarted: zoneEvals.some((item) => item.actualId),
        actualIds: [...new Set(zoneEvals.map((item) => item.actualId).filter(Boolean))].sort(),
      },
      residentService: {
        activeDeliveries: activeDeliveries.map((delivery) => delivery.id).sort(),
        supersededDeliveries: zoneDeliveries
          .filter((delivery) => supersededIds.has(delivery.id))
          .map((delivery) => delivery.id).sort(),
      },
      stationProof: {
        coverageProven: window ? counted.length > 0 : false,
        confirmedCount: counted.length,
        candidateCount: candidates.length,
      },
    };
    return {
      zone,
      wanted: window?.wanted ?? null,
      maxEvents: window?.maxEvents ?? null,
      stand: site?.stand ?? null,
      timebase: site?.timebase ?? null,
      pillars,
      credits: {
        used: counted.length,
        limit: window?.maxEvents ?? null,
        items: counted.map((item) => ({
          soundId: item.soundId,
          actualId: item.actualId,
          evidence: [...item.evidence].sort(),
        })).sort(byId),
      },
      quotaExceeded,
      candidates: candidates.map((item) => ({
        soundId: item.soundId,
        actualId: item.actualId,
        reasons: [...item.reasons].sort(),
        evidence: [...item.evidence].sort(),
      })).sort(byId),
      backgroundOnly: zoneEvals
        .filter((item) => item.status === 'background-only')
        .map((item) => item.soundId).sort(),
      backgrounds: zoneBackgrounds.sort((a, b) => a.lookId.localeCompare(b.lookId)),
      coverageProven: window ? counted.length > 0 : false,
      deliveries: {
        active: activeDeliveries.map((delivery) => delivery.id),
        superseded: zoneDeliveries
          .filter((delivery) => supersededIds.has(delivery.id))
          .map((delivery) => delivery.id),
      },
      blockingReasons: [...new Set(blockingReasons)],
    };
  });

  const booking = evaluateBookings({
    requests, sitesByZone, aliasGroups, unoccupied, backgrounds, approvals, zoneReports,
  });

  // 居民待完成的听测约定来自窄窗同意；更正后这些约定仍须接续，不随旧交付作废。
  const appointments = approvals
    .filter((approval) => approval.kind === 'narrow-window-agreed')
    .map((approval) => ({
      appointmentId: approval.id,
      zone: approval.zone,
      kind: 'resident-listening',
      span: approval.span,
      status: 'pending',
    }))
    .sort((a, b) => a.appointmentId.localeCompare(b.appointmentId));

  const supersededDeliveries = deliveries
    .filter((delivery) => delivery.supersedes)
    .map((delivery) => ({
      correctionId: delivery.id,
      supersedes: delivery.supersedes,
      zone: delivery.zone,
      observed: [...delivery.observed].sort(),
    }))
    .sort((a, b) => a.correctionId.localeCompare(b.correctionId));

  return {
    zones: zoneReports,
    soundEvaluations: evaluations,
    bookings: booking.decisions,
    bookingPlans: booking.plans,
    appointments,
    deliveries: {
      active: deliveries.filter((delivery) =>
        !deliveries.some((other) => other.supersedes === delivery.id))
        .map((delivery) => delivery.id).sort(),
      superseded: supersededDeliveries,
    },
    actuals: actuals
      .map((look) => ({ lookId: look.id, field: look.field, at: look.at }))
      .sort((a, b) => a.lookId.localeCompare(b.lookId)),
    streams: Object.fromEntries(
      STREAMS.map((stream) => [stream, index[stream].size])),
  };
}

// 居民窗内已取得结果后的更正：旧交付标作废保留痕迹，下一张预约与待办听测原样接续。
export function applyCorrection(snapshot, correction) {
  const report = snapshot.zones.find((zone) => zone.zone === correction.zone);
  if (!report) throw new Error(`未知街区 ${correction.zone}，无法办理更正`);
  if (!report.deliveries.active.includes(correction.supersedes)) {
    throw new Error('只能更正当前生效的居民交付');
  }
  const nextRequests = snapshot.bookings.map((item) => item.requestId);
  const pendingAppointments = snapshot.appointments
    .filter((item) => item.zone === correction.zone)
    .map((item) => item.appointmentId);
  return {
    zone: correction.zone,
    correctedDelivery: correction.id,
    supersededDelivery: correction.supersedes,
    handoff: {
      nextRequests,
      pendingAppointments,
      note: '运营下一张预约保持排队，居民待完成听测约定接续到更正后的交付',
    },
  };
}
