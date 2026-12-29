/**
 * Provides methods dealing with playlist sliding and drift
 */

import { stringify } from './safe-json-stringify';
import { DateRange } from '../loader/date-range';
import { assignProgramDateTime, mapDateRanges } from '../loader/m3u8-parser';
import { PlaylistLevelType } from '../types/loader';
import type { ILogger } from './logger';
import type { Fragment, MediaFragment, Part } from '../loader/fragment';
import type { LevelDetails } from '../loader/level-details';
import type { Level } from '../types/level';

type FragmentIntersection = (
  oldFrag: MediaFragment,
  newFrag: MediaFragment,
  newFragIndex: number,
) => void;
type PartIntersection = (oldPart: Part, newPart: Part) => void;

function updateFromToPTS(fragFrom: MediaFragment, fragTo: MediaFragment) {
  const fragToPTS = fragTo.startPTS as number;
  // if we know startPTS[toIdx]
  if (Number.isFinite(fragToPTS)) {
    // update fragment duration.
    // it helps to fix drifts between playlist reported duration and fragment real duration
    let duration: number = 0;
    let frag: Fragment;
    if (fragTo.sn > fragFrom.sn) {
      duration = fragToPTS - fragFrom.start;
      frag = fragFrom;
    } else {
      duration = fragFrom.start - fragToPTS;
      frag = fragTo;
    }
    if (frag.duration !== duration) {
      frag.setDuration(duration);
    }
    // we dont know startPTS[toIdx]
  } else if (fragTo.sn > fragFrom.sn) {
    const contiguous = fragFrom.cc === fragTo.cc;
    // TODO: With part-loading end/durations we need to confirm the whole fragment is loaded before using (or setting) minEndPTS
    if (contiguous && fragFrom.minEndPTS) {
      fragTo.setStart(fragFrom.start + (fragFrom.minEndPTS - fragFrom.start));
    } else {
      fragTo.setStart(fragFrom.start + fragFrom.duration);
    }
  } else {
    fragTo.setStart(Math.max(fragFrom.start - fragTo.duration, 0));
  }
}

export function updateFragPTSDTS(
  details: LevelDetails | undefined,
  frag: MediaFragment,
  startPTS: number,
  endPTS: number,
  startDTS: number,
  endDTS: number,
  iframesOnly: boolean | undefined,
  logger: ILogger,
): number {
  // Read before the fragment changes: its own setters count the change
  const marks = details && marksHolding(details);
  const parsedMediaDuration = endPTS - startPTS;
  if (parsedMediaDuration <= 0) {
    logger.warn('Fragment should have a positive duration', frag);
    endPTS = startPTS + frag.duration;
    endDTS = startDTS + frag.duration;
  }
  let maxStartPTS = startPTS;
  let minEndPTS = endPTS;
  const fragStartPts = frag.startPTS as number;
  const fragEndPts = frag.endPTS as number;
  if (Number.isFinite(fragStartPts)) {
    // delta PTS between audio and video
    const deltaPTS = Math.abs(fragStartPts - startPTS);
    if (details && deltaPTS > details.totalduration) {
      logger.warn(
        `media timestamps and playlist times differ by ${deltaPTS}s for level ${frag.level} ${details.url}`,
      );
    } else if (!Number.isFinite(frag.deltaPTS as number)) {
      frag.deltaPTS = deltaPTS;
    } else {
      frag.deltaPTS = Math.max(deltaPTS, frag.deltaPTS as number);
    }

    maxStartPTS = Math.max(startPTS, fragStartPts);
    startPTS = Math.min(startPTS, fragStartPts);
    startDTS =
      frag.startDTS !== undefined
        ? Math.min(startDTS, frag.startDTS)
        : startDTS;

    minEndPTS = Math.min(endPTS, fragEndPts);
    endPTS = Math.max(endPTS, fragEndPts);
    endDTS = frag.endDTS !== undefined ? Math.max(endDTS, frag.endDTS) : endDTS;
  }

  const drift = startPTS - frag.start;
  if (frag.start !== 0) {
    frag.setStart(startPTS);
  }
  frag.setDuration(endPTS - frag.start);
  frag.startPTS = startPTS;
  frag.maxStartPTS = maxStartPTS;
  frag.startDTS = startDTS;
  frag.endPTS = endPTS;
  frag.minEndPTS = minEndPTS;
  frag.endDTS = endDTS;

  return align(details, frag, drift, marks);
}

/**
 * Sets the PTS start of a fragment from its first loaded part, and aligns the fragments of `details` to it.
 */
export function updateFragStartPTS(
  details: LevelDetails | undefined,
  frag: MediaFragment,
  startPTS: number,
  startDTS: number,
  drift: number,
) {
  // Read before the fragment changes: its own setters count the change
  const marks = details && marksHolding(details);
  frag.startPTS = frag.maxStartPTS = startPTS;
  frag.startDTS = startDTS;
  if (frag.start !== 0) {
    frag.setStart(startPTS);
  }
  align(details, frag, drift, marks);
}

export function alignSliding(
  details: LevelDetails | undefined,
  frag: MediaFragment,
  drift: number,
): number {
  return align(details, frag, drift, details && marksHolding(details));
}

function align(
  details: LevelDetails | undefined,
  frag: MediaFragment,
  drift: number,
  marks: FragmentMarks | undefined,
): number {
  const sn = frag.sn;
  if (!details) {
    // The details holding the fragment are not known: those sharing its counter no longer have marks that hold
    if (frag.timing) {
      frag.timing.changes++;
    }
    return 0;
  }
  // Other details holding the fragment may have marks: they no longer hold
  fragmentTimingChanged(details);
  // exit if sn out of range
  if (
    sn < details.startSN ||
    sn > (details.fragmentHint?.sn || details.endSN)
  ) {
    return 0;
  }
  let i: number;
  const fragIdx = sn - details.startSN;
  const fragments = details.fragments;
  // update frag reference in fragments array
  // rationale is that fragments array might not contain this frag object.
  // this will happen if playlist has been refreshed between frag loading and call to updateFragPTSDTS()
  // if we don't update frag, we won't be able to propagate PTS info on the playlist
  // resulting in invalid sliding computation
  fragments[fragIdx] = frag;
  const timing = details.fragmentTiming;
  // Without marks the walks pass every fragment: they give each the counter of these details
  const attach = !marks && timing;
  if (timing) {
    frag.timing = timing;
  }
  const next: FragmentMarks = marks || {
    at: 0,
    startOffPTS: true,
    misplacedSN: details.fragmentMarks?.misplacedSN,
  };
  if (marks) {
    if (marks.inits?.indexOf(frag.initSegment) === -1) {
      marks.inits.push(frag.initSegment);
    }
    if (marks.ptsBoundSN !== undefined && marks.ptsBoundSN < sn) {
      marks.ptsBoundSN = sn;
    }
    if (frag.start !== frag.startPTS) {
      // The first fragment loaded at 0 keeps its start
      marks.startOffPTS = true;
    }
  }
  // After a previous alignment, fragments beyond the one it started from (`alignedIdx`) up to the last one it
  // positioned are already aligned in the same direction. Once a fragment past `alignedIdx` keeps its start,
  // `updateFromToPTS` would leave every fragment after it unchanged up to `listedFrom`, so the walk stops there.
  const alignedIdx =
    marks?.alignedSN !== undefined ? marks.alignedSN - details.startSN : -1;
  const bounded =
    alignedIdx >= 0 &&
    alignedIdx < fragments.length &&
    !holdsMisplaced(details);
  const listedFrom =
    marks?.alignedEndSN === undefined
      ? Infinity
      : marks.alignedEndSN - details.startSN + 1;
  // adjust fragment PTS/duration from seqnum-1 to frag 0
  for (i = fragIdx; i > 0; i--) {
    const fragTo = fragments[i - 1];
    if (attach) {
      fragTo.timing = attach;
    }
    const start = fragTo.start;
    updateFromToPTS(fragments[i], fragTo);
    if (
      bounded &&
      i - 1 <= alignedIdx &&
      i - 1 < listedFrom &&
      fragTo.start === start
    ) {
      break;
    }
  }

  // adjust fragment PTS/duration from seqnum to last frag
  for (i = fragIdx; i < fragments.length - 1; i++) {
    const fragTo = fragments[i + 1];
    if (attach) {
      fragTo.timing = attach;
    }
    const start = fragTo.start;
    updateFromToPTS(fragments[i], fragTo);
    if (
      bounded &&
      i + 1 >= alignedIdx &&
      i + 1 < listedFrom &&
      fragTo.start === start
    ) {
      // Fragments the last alignment did not position are placed from the one before them
      walkForward(details, listedFrom - 1);
      break;
    }
  }
  if (details.fragmentHint) {
    if (attach) {
      details.fragmentHint.timing = attach;
    }
    updateFromToPTS(fragments[fragments.length - 1], details.fragmentHint);
  }

  next.alignedSN = sn;
  next.alignedEndSN = undefined;
  details.PTSKnown = details.alignedSliding = true;
  setMarks(details, next);
  return drift;
}

type FragmentMarks = NonNullable<LevelDetails['fragmentMarks']>;

/**
 * Records a change to the timing of fragments of `details`. Other details of the same playlist type may hold the same
 * fragments: the change counter they share makes their marks stop holding too.
 */
export function fragmentTimingChanged(details: LevelDetails) {
  if (details.fragmentTiming) {
    details.fragmentTiming.changes++;
  }
}

// The marks of `details`, unless a fragment changed since they were set. Details without a counter (not loaded by
// a player) have no marks that hold.
function marksHolding(details: LevelDetails): FragmentMarks | undefined {
  const marks = details.fragmentMarks;
  return marks && marks.at === details.fragmentTiming?.changes
    ? marks
    : undefined;
}

// Marks are set only once every fragment of `details` and its hint have its counter
function setMarks(details: LevelDetails, marks: FragmentMarks) {
  marks.at = details.fragmentTiming?.changes ?? NaN;
  details.fragmentMarks = marks;
}

// Bounds the list of init segments the marks hold: `alignSliding` searches it on every fragment load, so a playlist
// with an init segment per segment would make each load scan the whole playlist
const MAX_HELD_INIT_SEGMENTS = 32;

export function mergeDetails(
  oldDetails: LevelDetails,
  newDetails: LevelDetails,
  logger: ILogger,
) {
  if (oldDetails === newDetails) {
    return;
  }
  // The previous playlist's marks, unless one of its fragments changed since they were set
  const oldMarks = marksHolding(oldDetails);
  // Init segments held by the previous playlist's fragments, a superset (undefined when unknown)
  const heldInits = oldMarks?.inits;
  // Details merged into or aligned before, or with a listed fragment that has PTS, may already hold fragments with PTS
  // that this merge does not reach
  let newMerged = !!newDetails.fragmentMarks;
  // Listed fragments get the counter of the new details here, skipped ones where they are filled in
  const timing = newDetails.fragmentTiming;
  if (!newMerged || timing) {
    const { fragments, fragmentHint } = newDetails;
    for (
      let i = fillsSkippedSegments(newDetails) ? newDetails.skippedSegments : 0;
      i <= fragments.length;
      i++
    ) {
      const frag = (i < fragments.length ? fragments[i] : fragmentHint) as
        | MediaFragment
        | undefined;
      if (frag) {
        if (timing) {
          frag.timing = timing;
        }
        if (Number.isFinite(frag.startPTS)) {
          newMerged = true;
          if (!timing) {
            break;
          }
        }
      }
    }
  }
  // Merging changes fragments both playlists hold, also when the delta update fails
  fragmentTimingChanged(oldDetails);
  if (newDetails.fragmentTiming !== oldDetails.fragmentTiming) {
    fragmentTimingChanged(newDetails);
  }
  const oldHasInits = !heldInits || heldInits.some((init) => init);
  // Track the last initSegment processed. Initialize it to the last one on the timeline.
  let currentInitSegment: Fragment | null = null;
  const oldFragments = oldDetails.fragments;
  for (let i = oldHasInits ? oldFragments.length - 1 : -1; i >= 0; i--) {
    const oldInit = oldFragments[i].initSegment;
    if (oldInit) {
      currentInitSegment = oldInit;
      break;
    }
  }

  if (oldDetails.fragmentHint) {
    // prevent PTS and duration from being adjusted on the next hint
    delete oldDetails.fragmentHint.endPTS;
  }
  // check if old/new playlists have fragments in common
  // loop through overlapping SN and update startPTS, cc, and duration if any found
  let PTSFrag: MediaFragment | undefined;
  let intersectedInitSegment = false;
  let ptsBoundSN = -1;
  // Skipped segments are filled in without passing them to the intersection callback when EXT-X-SKIP comes first
  const fillSkipped = fillsSkippedSegments(newDetails);
  const filledSkipped = mapFragmentIntersection(
    oldDetails,
    newDetails,
    (oldFrag, newFrag, newFragIndex) => {
      if (
        newFrag.cc !== oldFrag.cc &&
        (oldFrag.cc > newFrag.cc || newDetails.skippedSegments)
      ) {
        const ccOffset = oldFrag.cc - newFrag.cc;
        const { fragments, fragmentHint } = newDetails;
        // The fragment hint follows the fragments
        for (let i = newFragIndex; i < fragments.length; i++) {
          fragments[i].cc += ccOffset;
        }
        if (fragmentHint) {
          fragmentHint.cc += ccOffset;
        }
        newDetails.endCC = (fragmentHint || fragments[fragments.length - 1]).cc;
      }
      if (
        Number.isFinite(oldFrag.startPTS) &&
        Number.isFinite(oldFrag.endPTS)
      ) {
        newFrag.setStart((newFrag.startPTS = oldFrag.startPTS!));
        newFrag.startDTS = oldFrag.startDTS;
        newFrag.maxStartPTS = oldFrag.maxStartPTS;

        newFrag.endPTS = oldFrag.endPTS;
        newFrag.endDTS = oldFrag.endDTS;
        newFrag.minEndPTS = oldFrag.minEndPTS;
        newFrag.setDuration(oldFrag.endPTS! - oldFrag.startPTS!);

        if (newFrag.duration) {
          PTSFrag = newFrag;
        }
        ptsBoundSN = newFrag.sn;

        // PTS is known when any segment has startPTS and endPTS
        newDetails.PTSKnown = newDetails.alignedSliding = true;
      }

      if (oldFrag.hasStreams) {
        newFrag.elementaryStreams = oldFrag.elementaryStreams;
      }

      newFrag.loader = oldFrag.loader;
      newFrag.gap = oldFrag.gap || newFrag.gap;

      if (oldFrag.hasStats) {
        newFrag.stats = oldFrag.stats;
      }

      if (oldFrag.initSegment) {
        newFrag.initSegment = oldFrag.initSegment;
        currentInitSegment = oldFrag.initSegment;
        intersectedInitSegment = true;
      }
    },
  );

  const newFragments = newDetails.fragments;
  const { skippedSegments } = newDetails;
  // Only skipped segments can be missing when they are filled in: they come from the previous playlist
  let deltaUpdateFailed = fillSkipped && !filledSkipped;
  if (skippedSegments && !fillSkipped) {
    for (let i = 0; i < newFragments.length; i++) {
      if (!newFragments[i] as any) {
        deltaUpdateFailed = true;
        break;
      }
    }
  }
  // The previous playlist's fragment hint fills the skipped segment after the last of its fragments. When those
  // already reach the hint's sequence number (alignment places a loaded part of the hint in the fragments), the hint
  // fills a segment after its own.
  const { fragmentHint: oldHint, startSN: oldStartSN } = oldDetails;
  const hintIdx = oldStartSN + oldFragments.length - newDetails.startSN;
  let misplacedSN =
    oldHint &&
    oldStartSN + oldFragments.length > oldHint.sn &&
    newFragments[hintIdx] === oldHint
      ? newDetails.startSN + hintIdx
      : oldDetails.fragmentMarks?.misplacedSN;
  // Details merged into before keep a misplaced fragment that merge left
  const newMisplacedSN = newDetails.fragmentMarks?.misplacedSN;
  if (
    newMisplacedSN !== undefined &&
    (misplacedSN === undefined || misplacedSN < newMisplacedSN)
  ) {
    misplacedSN = newMisplacedSN;
  }
  // The intersection callback positions a fragment with PTS at its startPTS and sets PTSKnown. Filled-in skipped
  // segments up to the last one that may have PTS get the same here. Their other fields are already merged: they are
  // the previous playlist's fragments.
  const skippedToCheck = fillSkipped
    ? Math.min(
        skippedSegments,
        (oldMarks?.ptsBoundSN ?? Infinity) - newDetails.startSN + 1,
      )
    : 0;
  // The previous playlist's last alignment holds for the skipped segments while their timing is as it left it
  const canCarry =
    fillSkipped &&
    !deltaUpdateFailed &&
    oldMarks?.alignedSN !== undefined &&
    oldMarks.alignedSN >= newDetails.startSN &&
    !newMerged &&
    !holdsMisplaced(oldDetails) &&
    !(misplacedSN !== undefined && misplacedSN >= newDetails.startSN);
  // Skipped segments with PTS can then keep the timing the walk from the PTS fragment gives them, unless one does
  // not have its startPTS as its start (it moves to its startPTS), or program date times or date ranges are mapped
  // from the durations the intersection callback gives them
  const keepSkipped =
    canCarry &&
    !oldMarks!.startOffPTS &&
    !(oldDetails.hasProgramDateTime && !newDetails.hasProgramDateTime) &&
    !Object.keys(newDetails.dateRanges).length &&
    !(
      newDetails.canSkipDateRanges && Object.keys(oldDetails.dateRanges).length
    );
  // Whether positioning skipped segments with PTS changed the timing the last alignment left
  let skippedMoved = false;
  if (skippedToCheck > 0 && keepSkipped) {
    // Skipped segments with PTS already have the timing the walk from the PTS fragment gives them, and their
    // start is their startPTS. Only the newest ones, up to the PTS fragment if it is one of them, are positioned.
    if (PTSFrag) {
      ptsBoundSN = Math.max(
        ptsBoundSN,
        newDetails.startSN + skippedToCheck - 1,
      );
    } else {
      let found = false;
      for (let i = skippedToCheck; i--; ) {
        const frag = newFragments[i];
        if (Number.isFinite(frag.startPTS) && Number.isFinite(frag.endPTS)) {
          const duration = frag.endPTS! - frag.startPTS!;
          // The PTS fragment is positioned again by `updateFragPTSDTS`
          skippedMoved = skippedMoved || (!duration && frag.duration !== 0);
          frag.setStart(frag.startPTS!);
          frag.setDuration(duration);
          if (!found) {
            found = true;
            ptsBoundSN = Math.max(ptsBoundSN, frag.sn);
          }
          newDetails.PTSKnown = newDetails.alignedSliding = true;
          if (frag.duration) {
            PTSFrag = frag;
            break;
          }
        }
      }
    }
  } else if (skippedToCheck > 0) {
    let skippedPTSFrag: MediaFragment | undefined;
    let skippedPTSSN = -1;
    for (let i = 0; i < skippedToCheck; i++) {
      const frag = newFragments[i] as MediaFragment | undefined;
      if (
        frag &&
        Number.isFinite(frag.startPTS) &&
        Number.isFinite(frag.endPTS)
      ) {
        const duration = frag.endPTS! - frag.startPTS!;
        skippedMoved =
          skippedMoved ||
          frag.start !== frag.startPTS ||
          frag.duration !== duration;
        frag.setStart(frag.startPTS!);
        frag.setDuration(duration);
        if (frag.duration) {
          skippedPTSFrag = frag;
        }
        skippedPTSSN = frag.sn;
        newDetails.PTSKnown = newDetails.alignedSliding = true;
      }
    }
    // The callback reaches skipped segments before the others
    PTSFrag = PTSFrag || skippedPTSFrag;
    ptsBoundSN = Math.max(ptsBoundSN, skippedPTSSN);
  }
  // The alignment holds up to the last skipped segment, or the last segment it positioned in the previous playlist
  const lastSkippedSN = newDetails.startSN + skippedSegments - 1;
  const alignedSN =
    canCarry && !skippedMoved
      ? Math.min(oldMarks!.alignedSN!, lastSkippedSN)
      : undefined;
  const marks: FragmentMarks = {
    at: 0,
    ptsBoundSN: newMerged ? undefined : ptsBoundSN,
    alignedSN,
    alignedEndSN:
      alignedSN === undefined
        ? undefined
        : Math.min(oldMarks!.alignedEndSN ?? Infinity, lastSkippedSN),
    // Skipped segments with PTS are at their startPTS now, and the others are listed and positioned by the
    // intersection callback, unless the details were merged into before
    startOffPTS: newMerged,
    misplacedSN,
  };
  setMarks(newDetails, marks);
  if (fillSkipped && !intersectedInitSegment && oldHasInits) {
    // Skipped segments filled from the previous playlist are intersecting segments too:
    // the last one with an init segment sets the current one
    for (let i = Math.min(skippedSegments, newFragments.length); i--; ) {
      const init = (newFragments[i] as MediaFragment | undefined)?.initSegment;
      if (init) {
        currentInitSegment = init;
        break;
      }
    }
  }
  const newHint = newDetails.fragmentHint;
  // Point segments with no init segment, or one with the same URI, at the current one. Skipped segments are only
  // checked when one of them may change: when one holds no init segment or another one with the same URI.
  const current = currentInitSegment as Fragment | null;
  const checkSkipped =
    !heldInits ||
    (current !== null &&
      heldInits.some(
        (init) => init !== current && (!init || init.relurl === current.relurl),
      ));
  const firstToCheck =
    fillSkipped && !deltaUpdateFailed && !checkSkipped ? skippedSegments : 0;
  let inits: (Fragment | null)[] | undefined = firstToCheck
    ? heldInits!.slice()
    : [];
  let lastInit: Fragment | null | undefined;
  // The fragment hint follows the fragments
  for (let i = firstToCheck; i <= newFragments.length; i++) {
    const frag = (i < newFragments.length ? newFragments[i] : newHint) as
      | MediaFragment
      | undefined;
    if (!frag) {
      continue;
    }
    if (
      current &&
      (!frag.initSegment || frag.initSegment.relurl === current.relurl)
    ) {
      frag.initSegment = current;
    }
    const init = frag.initSegment;
    if (inits && init !== lastInit) {
      lastInit = init;
      if (inits.indexOf(init) === -1) {
        if (inits.length < MAX_HELD_INIT_SEGMENTS) {
          inits.push(init);
        } else {
          // A long list is dropped: the next merge checks every segment and lists them again
          inits = undefined;
        }
      }
    }
  }
  marks.inits = inits;
  const fragmentsToCheck = () =>
    newHint ? newFragments.concat(newHint) : newFragments;

  if (newDetails.skippedSegments) {
    newDetails.deltaUpdateFailed = deltaUpdateFailed;
    if (newDetails.deltaUpdateFailed) {
      logger.warn(
        '[level-helper] Previous playlist missing segments skipped in delta playlist',
      );
      for (let i = newDetails.skippedSegments; i--; ) {
        newFragments.shift();
      }
      newDetails.startSN = newFragments[0].sn;
    } else {
      if (newDetails.canSkipDateRanges) {
        newDetails.dateRanges = mergeDateRanges(
          oldDetails.dateRanges,
          newDetails,
          logger,
        );
      }
      const assignDateTimes =
        oldDetails.hasProgramDateTime && !newDetails.hasProgramDateTime;
      // Program date times are only needed to fill in dates or to map date ranges
      if (assignDateTimes || Object.keys(newDetails.dateRanges).length) {
        const programDateTimes = oldDetails.fragments.filter(
          (frag) => frag.rawProgramDateTime,
        );
        if (assignDateTimes) {
          const frags = fragmentsToCheck();
          for (let i = 1; i < frags.length; i++) {
            if (frags[i].programDateTime === null) {
              assignProgramDateTime(frags[i], frags[i - 1], programDateTimes);
            }
          }
        }
        mapDateRanges(programDateTimes, newDetails);
      }
    }
    newDetails.endCC = newFragments[newFragments.length - 1].cc;
  } else if (
    newDetails.startSN > oldDetails.endSN &&
    newFragments[0].cc < oldDetails.endCC
  ) {
    const ccOffset = oldDetails.endCC - newFragments[0].cc;
    fragmentsToCheck().forEach((frag) => {
      frag.cc += ccOffset;
    });
    newDetails.endCC += ccOffset;
  }
  if (!newDetails.startCC) {
    const fragPriorToNewStart = getFragmentWithSN(
      oldDetails,
      newDetails.startSN - 1,
    );
    newDetails.startCC = fragPriorToNewStart?.cc ?? newFragments[0].cc;
  }

  // Merge parts
  mapPartIntersection(
    oldDetails.partList,
    newDetails.partList,
    (oldPart: Part, newPart: Part) => {
      newPart.elementaryStreams = oldPart.elementaryStreams;
      newPart.stats = oldPart.stats;
      // Use locally set gap or GAP attribute introduced in playlist
      newPart.gap = oldPart.gap || newPart.gap;
    },
  );

  // if at least one fragment contains PTS info, recompute PTS information for all fragments
  if (PTSFrag) {
    const iframesOnly =
      newDetails.iframesOnly && PTSFrag.type === PlaylistLevelType.MAIN;
    // The walk from the PTS fragment stops where the last alignment still holds
    updateFragPTSDTS(
      newDetails,
      PTSFrag,
      PTSFrag.startPTS as number,
      PTSFrag.endPTS as number,
      PTSFrag.startDTS as number,
      PTSFrag.endDTS as number,
      iframesOnly,
      logger,
    );
  } else {
    // ensure that delta is within oldFragments range
    // also adjust sliding in case delta is 0 (we could have old=[50-60] and new=old=[50-61])
    // in that case we also need to adjust start offset of all fragments
    if (adjustSliding(oldDetails, newDetails)) {
      // Listed segments with PTS but no duration may have moved off their startPTS
      marks.startOffPTS = true;
    }
    // Only listed segments moved, which a carried alignment did not position
    setMarks(newDetails, marks);
  }

  if (newFragments.length) {
    newDetails.totalduration = newDetails.edge - newFragments[0].start;
  }

  newDetails.driftStartTime = oldDetails.driftStartTime;
  newDetails.driftStart = oldDetails.driftStart;
  const advancedDateTime = newDetails.advancedDateTime;
  if (newDetails.advanced && advancedDateTime) {
    const edge = newDetails.edge;
    if (!newDetails.driftStart) {
      newDetails.driftStartTime = advancedDateTime;
      newDetails.driftStart = edge;
    }
    newDetails.driftEndTime = advancedDateTime;
    newDetails.driftEnd = edge;
  } else {
    newDetails.driftEndTime = oldDetails.driftEndTime;
    newDetails.driftEnd = oldDetails.driftEnd;
    newDetails.advancedDateTime = oldDetails.advancedDateTime;
  }
  if (newDetails.requestScheduled === -1) {
    newDetails.requestScheduled = oldDetails.requestScheduled;
  }
}

// Whether `mapFragmentIntersection` fills in skipped segments without passing them to the intersection callback:
// when the playlist conforms by listing EXT-X-SKIP once and before every segment
function fillsSkippedSegments(newDetails: LevelDetails): boolean {
  return (
    !!newDetails.skippedSegments &&
    !newDetails.fragments[0] &&
    !newDetails.playlistParsingError
  );
}

function mergeDateRanges(
  oldDateRanges: Record<string, DateRange | undefined>,
  newDetails: LevelDetails,
  logger: ILogger,
): Record<string, DateRange | undefined> {
  const { dateRanges: deltaDateRanges, recentlyRemovedDateranges } = newDetails;
  // Keep the null prototype from LevelDetails so an ID that matches an
  // Object.prototype property is not mistaken for an existing DateRange.
  const dateRanges = Object.assign(
    Object.create(null),
    oldDateRanges,
  ) as Record<string, DateRange | undefined>;
  if (recentlyRemovedDateranges) {
    recentlyRemovedDateranges.forEach((id) => {
      delete dateRanges[id];
    });
  }
  const mergeIds = Object.keys(dateRanges);
  const mergeCount = mergeIds.length;
  if (!mergeCount) {
    return deltaDateRanges;
  }
  Object.keys(deltaDateRanges).forEach((id) => {
    const mergedDateRange = dateRanges[id];
    const dateRange = new DateRange(deltaDateRanges[id]!.attr, mergedDateRange);
    if (dateRange.isValid) {
      dateRanges[id] = dateRange;
      if (!mergedDateRange) {
        dateRange.tagOrder += mergeCount;
      }
    } else {
      logger.warn(
        `Ignoring invalid Playlist Delta Update DATERANGE tag: "${stringify(
          deltaDateRanges[id]!.attr,
        )}"`,
      );
    }
  });
  return dateRanges;
}

// Whether `details` may hold a fragment after its own sequence number
function holdsMisplaced(details: LevelDetails): boolean {
  const misplacedSN = details.fragmentMarks?.misplacedSN;
  return misplacedSN !== undefined && misplacedSN >= details.startSN;
}

// Positions every fragment after `fromIndex` from the one before it
function walkForward(details: LevelDetails, fromIndex: number) {
  const { fragments } = details;
  for (let i = fromIndex; i < fragments.length - 1; i++) {
    updateFromToPTS(fragments[i], fragments[i + 1]);
  }
}

export function mapPartIntersection(
  oldParts: Part[] | null,
  newParts: Part[] | null,
  intersectionFn: PartIntersection,
) {
  if (oldParts && newParts) {
    let delta = 0;
    for (let i = 0, len = oldParts.length; i < len; i++) {
      const oldPart = oldParts[i];
      const newPart = newParts[i + delta];
      if (
        (oldPart as any) &&
        (newPart as any) &&
        oldPart.index === newPart.index &&
        oldPart.fragment.sn === newPart.fragment.sn
      ) {
        intersectionFn(oldPart, newPart);
      } else {
        delta--;
      }
    }
  }
}

/**
 * Calls `intersectionFn` with each fragment of `oldDetails` and the fragment of `newDetails` with the same sequence
 * number (the fragment hint follows the fragments), filling in segments skipped by a delta update with the previous
 * playlist's fragments. Returns false when a delta update skipped segments the previous playlist does not have.
 */
export function mapFragmentIntersection(
  oldDetails: LevelDetails,
  newDetails: LevelDetails,
  intersectionFn: FragmentIntersection,
): boolean {
  const skippedSegments = newDetails.skippedSegments;
  const start =
    Math.max(oldDetails.startSN, newDetails.startSN) - newDetails.startSN;
  const end =
    (oldDetails.fragmentHint ? 1 : 0) +
    (skippedSegments
      ? newDetails.endSN
      : Math.min(oldDetails.endSN, newDetails.endSN)) -
    newDetails.startSN;
  const delta = newDetails.startSN - oldDetails.startSN;
  const { fragments: newFrags, fragmentHint: newHint } = newDetails;
  const { fragments: oldFrags, fragmentHint: oldHint } = oldDetails;
  // The fragment hint follows the fragments (in the previous playlist, once it has a duration)
  const oldHintIdx = oldHint?.duration ? oldFrags.length : -1;
  const oldAt = (j: number) =>
    j === oldHintIdx ? oldHint : (oldFrags[j] as MediaFragment | undefined);
  const newAt = (j: number) =>
    j === newFrags.length
      ? newHint
      : (newFrags[j] as MediaFragment | undefined);

  let i = start;
  let filledSkipped = true;
  if (fillsSkippedSegments(newDetails)) {
    // Fill in skipped segments in delta playlist with the previous playlist's fragments.
    // These are the same objects, already merged when the previous playlist loaded, so they are not
    // passed to `intersectionFn`.
    const filledEnd = Math.min(skippedSegments - 1, end);
    filledSkipped = start === 0 && filledEnd === skippedSegments - 1;
    for (; i <= filledEnd; i++) {
      const oldFrag = oldAt(delta + i);
      if (!newFrags[i] as any) {
        if (oldFrag) {
          newFrags[i] = oldFrag;
          if (newDetails.fragmentTiming) {
            oldFrag.timing = newDetails.fragmentTiming;
          }
        } else {
          filledSkipped = false;
        }
      }
    }
  }
  for (; i <= end; i++) {
    const oldFrag = oldAt(delta + i);
    let newFrag = newAt(i);
    if (skippedSegments && !newFrag && oldFrag) {
      // Fill in skipped segments in delta playlist
      newFrag = newFrags[i] = oldFrag;
      if (newDetails.fragmentTiming) {
        oldFrag.timing = newDetails.fragmentTiming;
      }
    }
    if (oldFrag && newFrag) {
      intersectionFn(oldFrag, newFrag, i);
      const uriBefore = oldFrag.relurl;
      const uriAfter = newFrag.relurl;
      if (uriBefore && notEqualAfterStrippingQueries(uriBefore, uriAfter)) {
        newDetails.playlistParsingError = getSequenceError(
          `media sequence mismatch ${newFrag.sn}:`,
          oldDetails,
          newDetails,
          oldFrag,
          newFrag,
        );
        return filledSkipped;
      } else if (oldFrag.cc !== newFrag.cc) {
        newDetails.playlistParsingError = getSequenceError(
          `discontinuity sequence mismatch (${oldFrag.cc}!=${newFrag.cc})`,
          oldDetails,
          newDetails,
          oldFrag,
          newFrag,
        );
        return filledSkipped;
      }
    }
  }
  return filledSkipped;
}

function getSequenceError(
  message: string,
  oldDetails: LevelDetails,
  newDetails: LevelDetails,
  oldFrag: MediaFragment,
  newFrag: MediaFragment,
): Error {
  return new Error(
    `${message} ${newFrag.url}
Playlist starting @${oldDetails.startSN}
${oldDetails.m3u8}

Playlist starting @${newDetails.startSN}
${newDetails.m3u8}`,
  );
}

export function adjustSliding(
  oldDetails: LevelDetails,
  newDetails: LevelDetails,
  matchingStableVariantOrRendition: boolean = true,
  logger?: ILogger,
): number {
  const skippedSegments = newDetails.skippedSegments;
  // First segment not skipped by EXT-X-SKIP (skipped segments are filled in by `mergeDetails` and already positioned)
  const firstFragment: MediaFragment | null | undefined =
    newDetails.fragments[skippedSegments] || newDetails.fragmentHint;
  if (!firstFragment) {
    return 0;
  }
  const delta = newDetails.startSN + skippedSegments - oldDetails.startSN;
  const oldFragments = oldDetails.fragments;
  // Media Sequence Numbers are only comparable between updates of the same playlist
  const samePlaylistAdvancedOrStable =
    matchingStableVariantOrRendition && delta >= 0;
  let start: number;
  if (samePlaylistAdvancedOrStable && delta < oldFragments.length) {
    start = oldFragments[delta].start;
    logger?.log(
      `Aligning playlists based on SN ${newDetails.startSN} (start: ${start})`,
    );
  } else if (
    samePlaylistAdvancedOrStable &&
    newDetails.startSN === oldDetails.endSN + 1
  ) {
    start = oldDetails.fragmentEnd;
    logger?.log(
      `Aligning playlists based on first/last SN ${newDetails.startSN} (start: ${start})`,
    );
  } else if (samePlaylistAdvancedOrStable) {
    // align with expected position (updated playlist start sequence is past end sequence of last update)
    start = oldDetails.fragmentStart + delta * newDetails.levelTargetDuration;
  } else if (
    !skippedSegments &&
    (newDetails.fragmentStart === (newDetails.appliedTimelineOffset || 0) ||
      (!matchingStableVariantOrRendition &&
        oldFragments.length > 0 &&
        !playlistsOverlap(oldDetails, newDetails)))
  ) {
    // Overlap with the other playlist when there is no earlier information to position new details
    // (different variant or rendition, or an update that went back in sequence), or when details
    // positioned from their own history do not overlap a different playlist at all
    start = oldDetails.fragmentStart;
    logger?.log(
      `Aligning playlist start with ${matchingStableVariantOrRendition ? 'last update' : 'other playlist'} (start: ${start})`,
    );
  } else {
    // new details already has a sliding offset or has skipped segments
    return 0;
  }
  const sliding = start - firstFragment.start;
  addSliding(newDetails, sliding, skippedSegments);
  return sliding;
}

function playlistsOverlap(a: LevelDetails, b: LevelDetails): boolean {
  return a.fragmentStart < b.edge && b.fragmentStart < a.edge;
}

export function addSliding(
  details: LevelDetails,
  sliding: number,
  fromIndex: number = 0,
) {
  if (sliding) {
    // Fragments with a counter count the change
    const fragments = details.fragments;
    for (let i = fromIndex; i < fragments.length; i++) {
      fragments[i].addStart(sliding);
    }
    if (details.fragmentHint) {
      details.fragmentHint.addStart(sliding);
    }
  }
}

export function computeReloadInterval(
  newDetails: LevelDetails,
  distanceToLiveEdgeMs: number = Infinity,
): number {
  let reloadInterval = 1000 * newDetails.targetduration;

  if (newDetails.updated) {
    // Use last segment duration when shorter than target duration and near live edge
    const fragments = newDetails.fragments;
    const liveEdgeMaxTargetDurations = 4;
    if (
      fragments.length &&
      reloadInterval * liveEdgeMaxTargetDurations > distanceToLiveEdgeMs
    ) {
      const lastSegmentDuration =
        fragments[fragments.length - 1].duration * 1000;
      if (lastSegmentDuration > 0 && lastSegmentDuration < reloadInterval) {
        reloadInterval = lastSegmentDuration;
      }
    }
  } else {
    // estimate = 'miss half average';
    // follow HLS Spec, If the client reloads a Playlist file and finds that it has not
    // changed then it MUST wait for a period of one-half the target
    // duration before retrying.
    reloadInterval /= 2;
  }

  return Math.round(reloadInterval);
}

export function getFragmentWithSN(
  details: LevelDetails | undefined,
  sn: number,
  fragCurrent?: Fragment | null,
): MediaFragment | null {
  if (!details) {
    return null;
  }
  let fragment = details.fragments[sn - details.startSN] as
    | MediaFragment
    | undefined;
  if (fragment) {
    return fragment;
  }
  fragment = details.fragmentHint;
  if (fragment?.sn === sn) {
    return fragment;
  }
  if (fragCurrent && sn < details.startSN && fragCurrent.sn === sn) {
    return fragCurrent as MediaFragment;
  }
  return null;
}

export function getPartWith(
  details: LevelDetails | undefined,
  sn: number,
  partIndex: number,
): Part | null {
  if (!details) {
    return null;
  }
  return findPart(details.partList, sn, partIndex);
}

export function findPart(
  partList: Part[] | null | undefined,
  sn: number,
  partIndex: number,
): Part | null {
  if (partList) {
    for (let i = partList.length; i--; ) {
      const part = partList[i];
      if (part.index === partIndex && part.fragment.sn === sn) {
        return part;
      }
    }
  }
  return null;
}

export function reassignFragmentLevelIndexes(levels: Level[]) {
  levels.forEach((level, index) => {
    level.details?.fragments.forEach((fragment) => {
      fragment.level = index;
      if (fragment.initSegment) {
        fragment.initSegment.level = index;
      }
    });
  });
}

function notEqualAfterStrippingQueries(
  uriBefore: string,
  uriAfter: string | undefined,
): boolean {
  if (uriBefore !== uriAfter && uriAfter) {
    return stripQuery(uriBefore) !== stripQuery(uriAfter);
  }
  return false;
}

function stripQuery(uri: string): string {
  return uri.replace(/\?[^?]*$/, '');
}
