import { expect } from 'chai';
import Cea708Parser from '../../../src/utils/cea-708-parser';
import type { CaptionScreen } from '../../../src/utils/cea-608-parser';

type Cue = {
  service: number;
  start: number;
  end: number;
  lines: Record<number, string>;
  screen: string[];
};

const LOWER_LEFT = 6;

/** DefineWindow, by default for two rows at the bottom left */
function defineWindow(
  id: number,
  {
    visible = false,
    relative = false,
    vertical = 74,
    horizontal = 0,
    anchor = LOWER_LEFT,
    rows = 2,
    cols = 42,
    windowStyle = 1,
    penStyle = 1,
  } = {},
) {
  return [
    0x98 + id,
    (visible ? 0x20 : 0) | 0x18,
    (relative ? 0x80 : 0) | vertical,
    horizontal,
    (anchor << 4) | (rows - 1),
    cols - 1,
    (windowStyle << 3) | penStyle,
  ];
}

function text(value: string): number[] {
  return value.split('').map((char) => char.charCodeAt(0));
}

const display = (...ids: number[]) => [0x89, bitmap(ids)];
const hide = (...ids: number[]) => [0x8a, bitmap(ids)];
const toggle = (...ids: number[]) => [0x8b, bitmap(ids)];
const clear = (...ids: number[]) => [0x88, bitmap(ids)];
const remove = (...ids: number[]) => [0x8c, bitmap(ids)];
const setWindow = (id: number) => [0x80 + id];
const setPenLocation = (row: number, col: number) => [0x92, row, col];
const justify = (value: number) => [0x97, 0, 0, value, 0];
const CR = 0x0d;
const FF = 0x0c;
const HCR = 0x0e;
const BS = 0x08;

function bitmap(ids: number[]) {
  return ids.reduce((bits, id) => bits | (1 << id), 0);
}

function serviceBlock(service: number, data: number[]): number[] {
  return service < 7
    ? [(service << 5) | data.length, ...data]
    : [(7 << 5) | data.length, service, ...data];
}

/** A DTVCC packet as cc_data triplets */
function packet(blocks: number[]): number[][] {
  const bytes = [0, ...blocks];
  if (bytes.length % 2) {
    bytes.push(0);
  }
  bytes[0] = (bytes.length / 2) & 0x3f;
  const triplets: number[][] = [];
  for (let i = 0; i < bytes.length; i += 2) {
    triplets.push([i ? 0xfe : 0xff, bytes[i], bytes[i + 1]]);
  }
  return triplets;
}

function ccData(triplets: number[][]): Uint8Array {
  return Uint8Array.from([
    0xc0 | triplets.length,
    0xff,
    ...triplets.reduce((all, triplet) => all.concat(triplet), []),
  ]);
}

describe('CEA-708 parser', function () {
  let cues: Cue[];
  let resets: number;
  let parser: Cea708Parser;

  function createParser(...services: number[]) {
    return new Cea708Parser(services, (service) => {
      let cue: Cue;
      return {
        newCue(start: number, end: number, screen: CaptionScreen) {
          const rows = screen.rows.map((row) =>
            row.chars.map(({ uchar }) => uchar).join(''),
          );
          const lines: Record<number, string> = {};
          rows.forEach((row, i) => {
            if (row.trim()) {
              lines[i] = row.trim();
            }
          });
          cue = { service, start, end, lines, screen: rows };
        },
        dispatchCue() {
          cues.push(cue);
        },
        reset() {
          resets++;
        },
      } as any;
    });
  }

  /** Send commands of one service in a packet that fits in one frame */
  function send(time: number, ...data: Array<number | number[]>) {
    const bytes = ([] as number[]).concat(...data);
    const blocks: number[] = [];
    for (let i = 0; i < bytes.length; i += 31) {
      blocks.push(...serviceBlock(1, bytes.slice(i, i + 31)));
    }
    parser.addData(time, ccData(packet(blocks)));
  }

  function summary() {
    return cues.map(({ start, end, lines }) => [
      start,
      end,
      Object.keys(lines)
        .map((key) => lines[key])
        .join('\n'),
    ]);
  }

  beforeEach(function () {
    cues = [];
    resets = 0;
    parser = createParser(1);
  });

  describe('packets', function () {
    const caption = [...defineWindow(0, { visible: true }), ...text('Hello')];

    it('collects a packet that is spread over frames', function () {
      const triplets = packet(serviceBlock(1, caption));
      parser.addData(1, ccData(triplets.slice(0, 3)));
      parser.addData(2, ccData(triplets.slice(3)));
      send(3, hide(0));
      expect(summary()).to.deep.equal([[2, 3, 'Hello']]);
    });

    it('ignores CEA-608 and invalid triplets between the parts of a packet', function () {
      const triplets = packet(serviceBlock(1, caption));
      triplets.splice(2, 0, [0xfc, 0x14, 0x2c], [0xfd, 0x80, 0x80]);
      triplets.splice(4, 0, [0xfa, 0x41, 0x42]);
      parser.addData(1, ccData(triplets));
      send(2, hide(0));
      expect(summary()).to.deep.equal([[1, 2, 'Hello']]);
    });

    it('skips data until the start of a packet', function () {
      const triplets = packet(serviceBlock(1, caption));
      parser.addData(1, ccData(triplets.slice(1)));
      send(2, hide(0));
      expect(cues).to.be.empty;
    });

    it('drops a packet that is cut off by the next one', function () {
      const triplets = packet(serviceBlock(1, caption));
      parser.addData(1, ccData(triplets.slice(0, -1)));
      send(2, defineWindow(0, { visible: true }), text('World'));
      send(3, hide(0));
      expect(summary()).to.deep.equal([[2, 3, 'World']]);
    });

    it('does not read past the triplets that are there', function () {
      const data = ccData(packet(serviceBlock(1, caption)));
      expect(() => parser.addData(1, data.subarray(0, 9))).to.not.throw();
      expect(() => parser.addData(1, new Uint8Array(0))).to.not.throw();
    });

    it('decodes the requested services only', function () {
      parser = createParser(2, 63);
      const caption = (value: string) => [
        ...defineWindow(0, { visible: true }),
        ...text(value),
      ];
      parser.addData(
        1,
        ccData(
          packet([
            ...serviceBlock(1, caption('one')),
            ...serviceBlock(2, caption('two')),
            ...serviceBlock(63, caption('last')),
          ]),
        ),
      );
      parser.addData(
        2,
        ccData(
          packet([
            ...serviceBlock(1, hide(0)),
            ...serviceBlock(2, hide(0)),
            ...serviceBlock(63, hide(0)),
          ]),
        ),
      );
      expect(cues.map(({ service, lines }) => [service, lines])).to.deep.equal([
        [2, { 13: 'two' }],
        [63, { 13: 'last' }],
      ]);
    });

    it('stops at the padding after the last service block', function () {
      parser.addData(
        1,
        ccData(packet([...serviceBlock(1, caption), 0, 0x21, 0x41, 0, 0])),
      );
      send(2, hide(0));
      expect(summary()).to.deep.equal([[1, 2, 'Hello']]);
    });
  });

  describe('cue times', function () {
    it('shows pop-on captions from display to hide', function () {
      send(1, defineWindow(0), text('First'), CR, text('caption'));
      send(2, display(0));
      send(3, defineWindow(1), text('Second'));
      send(4, toggle(0, 1));
      send(6, remove(1));
      expect(summary()).to.deep.equal([
        [2, 4, 'First\ncaption'],
        [4, 6, 'Second'],
      ]);
    });

    it('starts a cue for every line of roll-up captions', function () {
      send(1, defineWindow(0, { visible: true }));
      send(2, text('one'));
      send(3, text(' line'));
      send(4, CR);
      send(5, text('two'));
      send(6, CR, text('three'));
      send(7, CR);
      send(8, clear(0));
      expect(summary()).to.deep.equal([
        [2, 4, 'one line'],
        [4, 6, 'one line\ntwo'],
        [6, 7, 'two\nthree'],
        [7, 8, 'three'],
      ]);
    });

    it('ends the cue when text is erased or replaced', function () {
      send(1, defineWindow(0, { visible: true }), text('0-0'));
      send(2, setPenLocation(0, 2), text('1'));
      send(3, HCR, text('2-1'));
      send(4, FF, text('end'));
      send(5, 0x8f);
      expect(summary()).to.deep.equal([
        [1, 2, '0-0'],
        [2, 3, '0-1'],
        [3, 4, '2-1'],
        [4, 5, 'end'],
      ]);
    });

    it('corrects text with backspace', function () {
      send(1, defineWindow(0, { visible: true }), text('Helo'), BS, text('lo'));
      send(2, hide(0));
      expect(summary()).to.deep.equal([[1, 2, 'Hello']]);
    });

    it('keeps windows that are visible at the same time apart', function () {
      send(1, defineWindow(0, { visible: true, vertical: 4 }), text('top'));
      send(2, defineWindow(1, { visible: true }), text('bottom'));
      send(3, setWindow(0), 0x20, text('row'));
      send(4, hide(0));
      send(5, hide(1));
      expect(cues.map(({ start, end, lines }) => [start, end, lines])).to.eql([
        [1, 4, { 0: 'top row' }],
        [2, 5, { 13: 'bottom' }],
      ]);
    });

    it('ignores a window definition that is repeated', function () {
      const definition = defineWindow(0, { visible: true });
      send(1, definition, text('Hello'));
      send(2, definition, text(' again'));
      send(3, hide(0));
      expect(summary()).to.deep.equal([[1, 3, 'Hello again']]);
    });

    it('keeps the text when a window changes', function () {
      send(1, defineWindow(0, { rows: 3 }), text('a'), CR, text('b'), CR);
      send(2, text('c'), defineWindow(0, { visible: true, rows: 2 }));
      send(3, defineWindow(0, { visible: true, rows: 2, vertical: 4 }));
      send(4, hide(0));
      expect(cues.map(({ start, end, lines }) => [start, end, lines])).to.eql([
        [2, 3, { 13: 'b', 14: 'c' }],
        [3, 4, { 0: 'b', 1: 'c' }],
      ]);
    });

    it('ignores text without a window and windows that do not exist', function () {
      send(1, text('lost'), display(0));
      send(2, defineWindow(0, { visible: true }), text('kept'), setWindow(5));
      send(3, text(' too'), hide(5));
      send(4, hide(0));
      expect(summary()).to.deep.equal([[2, 4, 'kept too']]);
    });

    it('holds back what follows a delay', function () {
      send(1, defineWindow(0), text('Hello'), [0x8d, 15], display(0));
      send(2, text(' you'));
      send(5, hide(0));
      expect(summary()).to.deep.equal([[2.5, 5, 'Hello you']]);
    });

    it('ends a delay when it is cancelled', function () {
      send(1, defineWindow(0, { visible: true }), [0x8d, 50]);
      send(2, 0x8e, text('Hello'));
      send(3, hide(0));
      expect(summary()).to.deep.equal([[2, 3, 'Hello']]);
    });

    it('drops captions that a reset interrupts', function () {
      send(1, defineWindow(0, { visible: true }), text('Hello'));
      parser.reset();
      send(9, text('lost'), hide(0));
      expect(cues).to.be.empty;
      expect(resets).to.equal(1);
    });
  });

  describe('characters', function () {
    function decode(...data: number[]) {
      send(1, defineWindow(0, { visible: true }), data);
      send(2, remove(0));
      return summary().pop()![2];
    }

    it('decodes the four character sets', function () {
      expect(decode(0x41, 0x7f)).to.equal('A\u266a');
      expect(decode(0xa9, 0xe9, 0xff)).to.equal('\u00a9\u00e9\u00ff');
      expect(
        decode(...[0x2a, 0x25, 0x33, 0x39, 0x79].flatMap((c) => [0x10, c])),
      ).to.equal('\u0160\u2026\u201c\u2122\u215e');
      expect(decode(0x10, 0xa0)).to.equal('[CC]');
    });

    it('shows an underscore for undefined characters', function () {
      expect(decode(0x10, 0x22, 0x10, 0xb0)).to.equal('__');
    });

    it('decodes 16-bit characters', function () {
      expect(decode(0x18, 0x01, 0x06, 0x18, 0x5b, 0x57)).to.equal('\u0106字');
    });

    it('skips the parameters of codes that are not defined', function () {
      expect(
        decode(
          ...[0x41, 0x11, 0x42, 0x19, 0x42, 0x42],
          ...[0x10, 0x01, 0x10, 0x08, 0x42, 0x10, 0x10, 0x42, 0x42],
        ),
      ).to.equal('A');
      expect(
        decode(
          ...[0x10, 0x80, 0x42, 0x42, 0x42, 0x42, 0x41],
          ...[0x10, 0x88, 0x42, 0x42, 0x42, 0x42, 0x42],
          ...[0x10, 0x90, 0x02, 0x42, 0x42, 0x41, 0x93],
        ),
      ).to.equal('AA');
    });

    it('ignores a command that is cut off', function () {
      expect(decode(0x41, 0x92, 0x01)).to.equal('A');
      expect(() => send(3, 0x10)).to.not.throw();
      expect(() => send(3, 0x18, 0x41)).to.not.throw();
    });

    it('sets italics and underline', function () {
      let styles: Array<{ italics: boolean; underline: boolean }> = [];
      parser = new Cea708Parser(
        [1],
        () =>
          ({
            newCue(start, end, screen: CaptionScreen) {
              styles = screen.rows[13].chars
                .slice(0, 3)
                .map(({ penState: { italics, underline } }) => ({
                  italics,
                  underline,
                }));
            },
            dispatchCue() {},
          }) as any,
      );
      send(
        1,
        defineWindow(0, { visible: true }),
        ...[text('a'), [0x90, 5, 0x80], text('b'), [0x90, 5, 0x40], text('c')],
      );
      send(2, hide(0));
      expect(styles).to.deep.equal([
        { italics: false, underline: false },
        { italics: true, underline: false },
        { italics: false, underline: true },
      ]);
    });

    it('decodes a packet of a real stream', function () {
      // From https://github.com/video-dev/hls.js/issues/6754
      const bytes = (
        'ea 34 8c fd 98 18 e4 32 70 29 19 97 00 00 0e 00 92 00 00 90 05 00 3f ' +
        '91 2a 00 15 4f 20 d3 20 50 20 51 20 52 20 18 01 58 20 53 20 10 2a 20 ' +
        '54 20 18 01 64 20 55 20 3d 91 2a 00 15 da 20 18 01 6e 20 56 20 57 20 ' +
        '58 20 59 20 dd 20 5a 20 18 01 7d 88 fe 8b ff'
      )
        .split(' ')
        .map((byte) => parseInt(byte, 16));
      const triplets: number[][] = [];
      for (let i = 0; i < bytes.length; i += 2) {
        triplets.push([i ? 0xfe : 0xff, bytes[i], bytes[i + 1]]);
      }
      for (let i = 0; i < triplets.length; i += 20) {
        parser.addData(7, ccData(triplets.slice(i, i + 20)));
      }
      send(8, toggle(0));
      expect(cues[0].lines).to.deep.equal({
        14: 'O Ó P Q R Ř S Š T Ť U Ú Ů V W X Y Ý Z Ž',
      });
    });
  });

  describe('position', function () {
    function position(
      definition: Parameters<typeof defineWindow>[1],
      ...data: number[]
    ) {
      send(1, defineWindow(0, { visible: true, ...definition }), data);
      send(2, hide(0), remove(0));
      const { screen } = cues.pop()!;
      const row = screen.map((line) => !!line.trim()).indexOf(true);
      return [row, screen[row].search(/\S/)];
    }

    it('finds the row and column of each anchor point', function () {
      // One row of ten characters around the middle, which is row 7 and column 21.
      // Columns are scaled to the 32 columns that cue handlers expect.
      const center = { vertical: 37, horizontal: 105, rows: 3, cols: 10 };
      const rows = [7, 6, 5];
      const cols = [16, 12, 8];
      for (let anchor = 0; anchor < 9; anchor++) {
        expect(
          position({ ...center, anchor }, 0x41),
          `anchor ${anchor}`,
        ).to.deep.equal([rows[Math.floor(anchor / 3)], cols[anchor % 3]]);
      }
    });

    it('supports relative coordinates', function () {
      const relative = { relative: true, rows: 1, cols: 10 };
      expect(
        position({ ...relative, vertical: 0, anchor: 0 }, 0x41),
      ).to.deep.equal([0, 0]);
      expect(
        position(
          { ...relative, vertical: 50, horizontal: 50, anchor: 4 },
          0x41,
        ),
      ).to.deep.equal([7, 12]);
      expect(
        position({ ...relative, vertical: 99, anchor: 6 }, 0x41),
      ).to.deep.equal([14, 0]);
    });

    it('justifies text in the window', function () {
      const window = { rows: 1 };
      expect(position(window, 0x41, 0x41)).to.deep.equal([14, 0]);
      expect(position(window, ...justify(2), 0x41, 0x41)).to.deep.equal([
        14, 15,
      ]);
      expect(position(window, ...justify(1), 0x41, 0x41)).to.deep.equal([
        14, 30,
      ]);
      expect(position({ rows: 1, windowStyle: 3 }, 0x41, 0x41)).to.deep.equal([
        14, 15,
      ]);
    });

    it('indents text that does not start in the first column', function () {
      expect(position({}, ...setPenLocation(1, 21), 0x41)).to.deep.equal([
        14, 16,
      ]);
    });

    it('fits a line of 42 characters on the screen', function () {
      send(1, defineWindow(0, { visible: true, horizontal: 200, cols: 20 }));
      send(1, text('1234567890'.repeat(5)));
      send(2, hide(0));
      expect(cues[0].screen[13]).to.equal('1234567890'.repeat(4) + '12');
    });
  });
});
