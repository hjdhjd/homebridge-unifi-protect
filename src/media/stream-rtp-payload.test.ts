/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * stream-rtp-payload.test.ts: The RTP payload read (stream-rtp-payload.ts), row by row against packets laid out by RFC 3550.
 *
 * Each row is one packet written out in hex and the answer the read owes it: the payload and the timestamp for a packet with a payload, each header part the read
 * steps past moved alone, and nothing for a packet too short for the header it describes or with no payload past it. After the first octet every packet carries the
 * payload type 110, the sequence number 1, its timestamp and the synchronization source 0x11223344, and every byte of every packet is invented. The suite imports
 * nothing of the plugin's beyond the module it reads, and moves to HBPU beside it.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readRtpPayload } from "./stream-rtp-payload.ts";

describe("the payload and timestamp of an RTP packet (readRtpPayload)", () => {

  test("a packet answers its payload and timestamp past each part of the header it carries", () => {

    const rows: { label: string; packet: string; payload: string; timestamp: number }[] = [

      { label: "the fixed header alone", packet: "806e0001000003c011223344780102", payload: "780102", timestamp: 960 },
      { label: "two contributing sources", packet: "826e0001000007801122334400000001000000027803", payload: "7803", timestamp: 1920 },
      { label: "a header extension of one word", packet: "906e000100000b4011223344bede000110ff00007804", payload: "7804", timestamp: 2880 },
      { label: "padding of three octets", packet: "a06e000100000f00112233447805000003", payload: "7805", timestamp: 3840 },
      { label: "a contributing source, an empty extension and padding, at a timestamp past 2^31", packet: "b16e0001fffffc401122334400000009bede000078060202",
        payload: "7806", timestamp: 4294966336 }
    ];

    for(const { label, packet, payload, timestamp } of rows) {

      const read = readRtpPayload(Buffer.from(packet, "hex"));

      assert.ok(read, label + " reads a payload");
      assert.deepEqual({ payload: read.payload.toString("hex"), timestamp: read.timestamp }, { payload, timestamp }, label);
    }
  });

  test("the payload is a view into the packet's own bytes, with nothing copied", () => {

    const packet = Buffer.from("806e0001000003c011223344780102", "hex");
    const read = readRtpPayload(packet);

    assert.ok(read, "the packet reads a payload");
    assert.equal(read.payload.buffer, packet.buffer, "on the packet's own memory");
    assert.equal(read.payload.byteOffset, packet.byteOffset + 12, "starting past the fixed header");
  });

  test("a packet too short for its fixed header, or with no payload past it, reads nothing", () => {

    for(const packet of [ "806e0001000003c0112233", "806e0001000003c011223344" ]) {

      assert.equal(readRtpPayload(Buffer.from(packet, "hex")), null, packet + " reads nothing");
    }
  });

  test("a packet too short for the contributing sources, the extension or the padding it names reads nothing", () => {

    for(const packet of [ "836e0001000003c01122334400000001", "906e0001000003c01122334400", "906e0001000003c011223344bede000400000000",
      "a06e0001000003c0112233447803" ]) {

      assert.equal(readRtpPayload(Buffer.from(packet, "hex")), null, packet + " reads nothing");
    }
  });
});
