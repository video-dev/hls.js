import { CaptionScreen, CaptionsLogger, PenState } from './cea-608-parser';
import type OutputFilter from './output-filter';

/**
 * CEA-708 (DTVCC) caption decoder.
 *
 * Caption data arrives as `cc_data` triplets. Those with cc_type 3 and 2 make up
 * DTVCC packets. A packet has service blocks, and each service (language) has up to
 * eight windows that text is written to.
 *
 * The text of a window becomes a cue when it changes in a way that a viewer would
 * see as a new caption: when the window is hidden, cleared, scrolled or overwritten.
 * That is how the CEA-608 parser times its cues as well.
 *
 * Fonts, colors, borders and display effects have no counterpart in `CaptionScreen`
 * cues and are skipped.
 */

export type ServiceOutputFactory = (serviceNumber: number) => OutputFilter;

type StyledChar = { uchar: string; pen: PenState };

const NR_WINDOWS = 8;
// Rows and columns of CaptionScreen, which are also the maximum of CEA-708
const NR_ROWS = 15;
const NR_COLS = 42;

// The safe title area has 75 x 210 cells, and a character is 5 cells high and wide.
const CELLS_PER_CHAR = 5;
// Cue handlers derive the position of a cue from the 32 columns of CEA-608
const CEA_608_COLS = 32;

const JUSTIFY_RIGHT = 1;
const JUSTIFY_CENTER = 2;

const enum Code {
  BS = 0x08,
  FF = 0x0c,
  CR = 0x0d,
  HCR = 0x0e,
  EXT1 = 0x10,
  P16 = 0x18,
  CLW = 0x88,
  DSW = 0x89,
  HDW = 0x8a,
  TGW = 0x8b,
  DLW = 0x8c,
  DLY = 0x8d,
  DLC = 0x8e,
  RST = 0x8f,
  SPA = 0x90,
  SPC = 0x91,
  SPL = 0x92,
  SWA = 0x97,
  DF0 = 0x98,
}

// Number of parameter bytes for 0x80 to 0x9f
const C1_PARAMETERS = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 0, 0, 2, 3, 2, 0, 0, 0, 0, 4, 6, 6,
  6, 6, 6, 6, 6, 6,
];

// Unicode code points, as in the CEA-608 parser, so that the character set that a
// script is served with does not matter
const G2_CHARS: Record<number, number> = {
  0x20: 0x20, // transparent space
  0x21: 0xa0, // non-breaking transparent space
  0x25: 0x2026, // ellipsis
  0x2a: 0x160, // latin capital letter s with caron
  0x2c: 0x152, // latin capital ligature oe
  0x30: 0x2588, // full block
  0x31: 0x2018, // left single quotation mark
  0x32: 0x2019, // right single quotation mark
  0x33: 0x201c, // left double quotation mark
  0x34: 0x201d, // right double quotation mark
  0x35: 0x2022, // bullet
  0x39: 0x2122, // trade mark sign
  0x3a: 0x161, // latin small letter s with caron
  0x3c: 0x153, // latin small ligature oe
  0x3d: 0x2120, // service mark
  0x3f: 0x178, // latin capital letter y with diaeresis
  0x76: 0x215b, // vulgar fraction one eighth
  0x77: 0x215c, // vulgar fraction three eighths
  0x78: 0x215d, // vulgar fraction five eighths
  0x79: 0x215e, // vulgar fraction seven eighths
  0x7a: 0x2502, // box drawings light vertical
  0x7b: 0x2510, // box drawings light down and left
  0x7c: 0x2514, // box drawings light up and right
  0x7d: 0x2500, // box drawings light horizontal
  0x7e: 0x2518, // box drawings light up and left
  0x7f: 0x250c, // box drawings light down and right
};

const MUSIC_NOTE = 0x266a;
const UNDERSCORE = 0x5f;

function getExtendedChar(code: number): string {
  if (code === 0xa0) {
    return '[CC]'; // G3 only has the closed captions icon
  }
  return String.fromCharCode(G2_CHARS[code] || UNDERSCORE);
}

class Cea708Window {
  public visible: boolean = false;
  private definition: string = '';
  private rows: Array<StyledChar | undefined>[] = [];
  private rowCount: number = 1;
  private colCount: number = 1;
  private penRow: number = 0;
  private penCol: number = 0;
  private pen: PenState = new PenState();
  private justify: number = 0;
  private anchorPoint: number = 0;
  // Position of the anchor in characters
  private anchorRow: number = 0;
  private anchorCol: number = 0;
  private cueStartTime: number | null = null;
  private readonly output: OutputFilter;
  private readonly screen: CaptionScreen;

  constructor(output: OutputFilter, screen: CaptionScreen) {
    this.output = output;
    this.screen = screen;
  }

  define(time: number, params: number[]) {
    const definition = params.join();
    if (definition === this.definition) {
      // Repeated to help decoders that tune in. It changes nothing.
      return;
    }
    const visible = (params[0] & 0x20) !== 0;
    const relative = (params[1] & 0x80) !== 0;
    const anchorV = params[1] & 0x7f;
    const anchorH = params[2];
    const windowStyle = (params[5] >> 3) & 0x07;
    const isNew = !this.definition;

    this.endCue(time);
    this.definition = definition;
    this.anchorPoint = params[3] >> 4;
    this.anchorRow = relative
      ? (anchorV * NR_ROWS) / 100
      : anchorV / CELLS_PER_CHAR;
    this.anchorCol = relative
      ? (anchorH * NR_COLS) / 100
      : anchorH / CELLS_PER_CHAR;
    this.rowCount = Math.min((params[3] & 0x0f) + 1, NR_ROWS);
    this.colCount = (params[4] & 0x3f) + 1;
    // Keep the last rows when a window gets smaller
    while (this.penRow >= this.rowCount) {
      this.rows.shift();
      this.penRow--;
    }
    this.rows.length = Math.min(this.rows.length, this.rowCount);
    if (windowStyle || isNew) {
      // Predefined styles 3 and 6 are centered, the others are left justified
      this.justify =
        windowStyle === 3 || windowStyle === 6 ? JUSTIFY_CENTER : 0;
    }
    if (params[5] & 0x07 || isNew) {
      this.pen = new PenState();
    }
    this.visible = visible;
    this.startCue(time);
  }

  setAttributes(params: number[]) {
    this.justify = params[2] & 0x03;
  }

  setPenAttributes(params: number[]) {
    // Characters refer to the pen they were written with, so it is never changed
    this.pen = new PenState();
    this.pen.setStyles({
      italics: (params[1] & 0x80) !== 0,
      underline: (params[1] & 0x40) !== 0,
    });
  }

  setPenLocation(params: number[]) {
    this.penRow = Math.min(params[0] & 0x0f, this.rowCount - 1);
    this.penCol = params[1] & 0x3f;
  }

  setVisible(time: number, visible: boolean) {
    if (visible !== this.visible) {
      this.endCue(time);
      this.visible = visible;
      this.startCue(time);
    }
  }

  clear(time: number) {
    this.endCue(time);
    this.rows = [];
  }

  insertChar(time: number, uchar: string) {
    // Text that runs past the column count of the window is kept, because losing
    // words is worse than a long line. No row has more than 42 columns though.
    if (this.penCol >= NR_COLS) {
      return;
    }
    const row = (this.rows[this.penRow] ||= []);
    const replaced = row[this.penCol];
    if (!isBlank(replaced) && replaced!.uchar !== uchar) {
      this.endCue(time);
    }
    row[this.penCol++] = { uchar, pen: this.pen };
    this.startCue(time);
  }

  backspace() {
    if (this.penCol) {
      this.penCol--;
      delete this.rows[this.penRow]?.[this.penCol];
    }
  }

  formFeed(time: number) {
    this.clear(time);
    this.penRow = this.penCol = 0;
  }

  carriageReturn(time: number) {
    // End the cue also when nothing scrolls, so that lines show up one after another
    this.endCue(time);
    if (this.penRow + 1 < this.rowCount) {
      this.penRow++;
    } else {
      this.rows.shift();
    }
    this.penCol = 0;
    this.startCue(time);
  }

  horizontalCarriageReturn(time: number) {
    this.endCue(time);
    delete this.rows[this.penRow];
    this.penCol = 0;
    this.startCue(time);
  }

  private startCue(time: number) {
    if (this.cueStartTime === null && this.visible && !this.isEmpty()) {
      this.cueStartTime = time;
    }
  }

  endCue(time: number) {
    const startTime = this.cueStartTime;
    this.cueStartTime = null;
    if (startTime !== null && startTime < time && !this.isEmpty()) {
      this.render();
      this.output.newCue(startTime, time, this.screen);
      this.output.dispatchCue();
    }
  }

  private isEmpty(): boolean {
    return this.rows.every((row) => row.every(isBlank));
  }

  /**
   * Draw the window on the caption screen that cue handlers get.
   */
  private render() {
    const { anchorPoint, colCount, justify, rowCount, screen } = this;
    // Anchor points are numbered from left to right, then from top to bottom
    const top =
      this.anchorRow - ((rowCount - 1) * Math.floor(anchorPoint / 3)) / 2;
    const left = this.anchorCol - (colCount * (anchorPoint % 3)) / 2;
    const firstRow = clamp(Math.floor(top), 0, NR_ROWS - rowCount);

    screen.reset();
    this.rows.forEach((row, rowIndex) => {
      let start = 0;
      let end = row.length;
      while (start < end && isBlank(row[start])) {
        start++;
      }
      while (start < end && isBlank(row[end - 1])) {
        end--;
      }
      const length = end - start;
      let offset = left + start;
      if (justify === JUSTIFY_RIGHT || justify === JUSTIFY_CENTER) {
        const free = Math.max(0, colCount - length);
        offset = left + (justify === JUSTIFY_CENTER ? free / 2 : free);
      }
      const col = clamp(
        Math.round((offset * CEA_608_COLS) / NR_COLS),
        0,
        Math.min(CEA_608_COLS - 1, NR_COLS - length),
      );
      const { chars } = screen.rows[firstRow + rowIndex];
      for (let i = 0; i < length; i++) {
        const char = row[start + i];
        if (char) {
          chars[col + i].setChar(char.uchar, char.pen);
        }
      }
    });
  }
}

class Cea708Service {
  private windows: Array<Cea708Window | undefined> = [];
  private currentWindow: number = 0;
  private delayedUntil: number = 0;
  private outputs: OutputFilter[] = [];
  private readonly screen: CaptionScreen = new CaptionScreen(
    new CaptionsLogger(),
  );
  private readonly createOutput: () => OutputFilter;

  constructor(createOutput: () => OutputFilter) {
    this.createOutput = createOutput;
  }

  reset() {
    this.windows = [];
    this.currentWindow = 0;
    this.delayedUntil = 0;
    this.outputs.forEach((output) => output.reset());
  }

  parse(time: number, data: number[]) {
    let i = 0;
    while (i < data.length) {
      const code = data[i++];
      let length = 0;
      if (code < 0x20) {
        // C0
        if (code === Code.EXT1) {
          i = this.parseExtended(time, data, i);
          continue;
        }
        length = code < 0x10 ? 0 : code < 0x18 ? 1 : 2;
        if (i + length > data.length) {
          return;
        }
        if (code === Code.P16) {
          this.insertChar(
            time,
            String.fromCharCode((data[i] << 8) | data[i + 1]),
          );
        } else {
          this.parseControlCode(time, code);
        }
      } else if (code >= 0x80 && code < 0xa0) {
        // C1
        length = C1_PARAMETERS[code - 0x80];
        if (i + length > data.length) {
          return;
        }
        this.parseCommand(time, code, data.slice(i, i + length));
      } else {
        // G0 is ASCII apart from the music note, and G1 is ISO 8859-1
        this.insertChar(
          time,
          String.fromCharCode(code === 0x7f ? MUSIC_NOTE : code),
        );
      }
      i += length;
    }
  }

  /**
   * Parse the code after EXT1. Returns the position of the next code.
   */
  private parseExtended(time: number, data: number[], i: number): number {
    const code = data[i++];
    if (code < 0x20) {
      // C2 has no codes yet, only fixed lengths
      return i + (code >> 3);
    }
    if (code >= 0x80 && code < 0xa0) {
      // C3 has no codes yet either. The last 16 have their length in the next byte.
      return i + (code < 0x88 ? 4 : code < 0x90 ? 5 : 1 + (data[i] & 0x3f));
    }
    if (code !== undefined) {
      this.insertChar(time, getExtendedChar(code));
    }
    return i;
  }

  private insertChar(time: number, uchar: string) {
    this.windows[this.currentWindow]?.insertChar(this.getTime(time), uchar);
  }

  private parseControlCode(time: number, code: number) {
    const window = this.windows[this.currentWindow];
    if (!window) {
      return;
    }
    time = this.getTime(time);
    switch (code) {
      case Code.BS:
        window.backspace();
        break;
      case Code.FF:
        window.formFeed(time);
        break;
      case Code.CR:
        window.carriageReturn(time);
        break;
      case Code.HCR:
        window.horizontalCarriageReturn(time);
        break;
    }
  }

  private parseCommand(time: number, code: number, params: number[]) {
    if (code === Code.DLC || code === Code.RST) {
      // These two end a delay
      this.delayedUntil = 0;
    }
    time = this.getTime(time);
    const window = this.windows[this.currentWindow];
    if (code < Code.CLW) {
      if (this.windows[code & 0x07]) {
        this.currentWindow = code & 0x07;
      }
    } else if (code >= Code.DF0) {
      this.currentWindow = code & 0x07;
      (this.windows[this.currentWindow] ||= this.createWindow()).define(
        time,
        params,
      );
    } else {
      switch (code) {
        case Code.CLW:
          this.forWindows(params[0], (window) => window.clear(time));
          break;
        case Code.DSW:
          this.forWindows(params[0], (window) => window.setVisible(time, true));
          break;
        case Code.HDW:
          this.forWindows(params[0], (window) =>
            window.setVisible(time, false),
          );
          break;
        case Code.TGW:
          this.forWindows(params[0], (window) =>
            window.setVisible(time, !window.visible),
          );
          break;
        case Code.DLW:
          this.deleteWindows(time, params[0]);
          break;
        case Code.DLY:
          this.delayedUntil = time + params[0] / 10;
          break;
        case Code.RST:
          this.deleteWindows(time, 0xff);
          break;
        case Code.SPA:
          window?.setPenAttributes(params);
          break;
        case Code.SPL:
          window?.setPenLocation(params);
          break;
        case Code.SWA:
          window?.setAttributes(params);
          break;
      }
    }
  }

  /**
   * A delay holds back everything that follows it, so that text can be sent ahead of time.
   */
  private getTime(time: number): number {
    return Math.max(time, this.delayedUntil);
  }

  private createWindow(): Cea708Window {
    // Windows can be shown at the same time. An output filter only takes cues that
    // follow each other, so each window has its own.
    const id = this.currentWindow;
    return new Cea708Window(
      (this.outputs[id] ||= this.createOutput()),
      this.screen,
    );
  }

  private forWindows(bitmap: number, callback: (window: Cea708Window) => void) {
    for (let i = 0; i < NR_WINDOWS; i++) {
      const window = this.windows[i];
      if (window && bitmap & (1 << i)) {
        callback(window);
      }
    }
  }

  private deleteWindows(time: number, bitmap: number) {
    this.forWindows(bitmap, (window) => {
      window.endCue(time);
      this.windows[this.windows.indexOf(window)] = undefined;
    });
  }
}

function isBlank(char: StyledChar | undefined): boolean {
  return !char || char.uchar === ' ';
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

class Cea708Parser {
  private services: Record<number, Cea708Service | undefined> = {};
  private packet: number[] = [];
  private packetSize: number = 0;
  private readonly serviceNumbers: number[];
  private readonly createOutput: ServiceOutputFactory;

  /**
   * @param serviceNumbers - the services to decode, 1 to 63. Others are skipped.
   */
  constructor(serviceNumbers: number[], createOutput: ServiceOutputFactory) {
    this.serviceNumbers = serviceNumbers;
    this.createOutput = createOutput;
  }

  reset() {
    this.packet = [];
    this.packetSize = 0;
    for (const serviceNumber in this.services) {
      this.services[serviceNumber]!.reset();
    }
  }

  /**
   * @param time - presentation time of the frame in seconds
   * @param byteArray - `cc_data`: the count, a reserved byte and `count` triplets
   */
  addData(time: number, byteArray: Uint8Array) {
    const end = Math.min(2 + (byteArray[0] & 0x1f) * 3, byteArray.length);
    for (let i = 2; i + 2 < end; i += 3) {
      const ccValid = (byteArray[i] & 0x04) !== 0;
      const ccType = byteArray[i] & 0x03;
      if (!ccValid || ccType < 2) {
        continue;
      }
      if (ccType === 3) {
        // Start of a packet: 2 bits for the sequence number, 6 bits for the size
        this.packet = [];
        this.packetSize = (byteArray[i + 1] & 0x3f) * 2 || 128;
      } else if (!this.packetSize) {
        // Missed the start of this packet
        continue;
      }
      this.packet.push(byteArray[i + 1], byteArray[i + 2]);
      if (this.packet.length >= this.packetSize) {
        this.packetSize = 0;
        this.parsePacket(time, this.packet);
      }
    }
  }

  private parsePacket(time: number, packet: number[]) {
    let i = 1;
    while (i < packet.length) {
      const blockSize = packet[i] & 0x1f;
      let serviceNumber = packet[i++] >> 5;
      if (serviceNumber === 7 && blockSize) {
        serviceNumber = packet[i++] & 0x3f;
      }
      if (!serviceNumber) {
        // The rest of the packet is padding
        return;
      }
      if (this.serviceNumbers.indexOf(serviceNumber) !== -1) {
        const service = (this.services[serviceNumber] ||= new Cea708Service(
          () => this.createOutput(serviceNumber),
        ));
        service.parse(time, packet.slice(i, i + blockSize));
      }
      i += blockSize;
    }
  }
}

export default Cea708Parser;
