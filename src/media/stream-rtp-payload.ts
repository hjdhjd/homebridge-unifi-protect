/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * stream-rtp-payload.ts: the payload and timestamp of an RTP packet.
 *
 * A consumer that takes RTP packets and hands their payloads on, as a talker's sink on HAP-NodeJS's multi-tier camera stack hands each Opus packet to a talkback
 * session that writes its own RTP header, reads each packet's payload and timestamp here, past the header RFC 3550 lays out. The read is a pure function over the
 * packet's bytes and imports nothing, which lets it stand alone and move to HBPU as it is, beside HBPU's RtpPacketParser, which tells one kind of datagram from another
 * and exposes no payload.
 */

// The octets of the fixed header every RTP packet opens with, RFC 3550 section 5.1, and of each contributing source identifier and of the extension's own header,
// section 5.3.1, which counts its body in 32-bit words.
const RTP_FIXED_HEADER_LENGTH = 12;
const RTP_CSRC_LENGTH = 4;
const RTP_EXTENSION_HEADER_LENGTH = 4;
const RTP_WORD_LENGTH = 4;

// The bits of the first octet the read follows: the padding bit, the extension bit and the count of contributing source identifiers.
const RTP_PADDING_BIT = 0x20;
const RTP_EXTENSION_BIT = 0x10;
const RTP_CSRC_COUNT_MASK = 0x0f;

// The octet the timestamp opens at in the fixed header.
const RTP_TIMESTAMP_OFFSET = 4;

/**
 * Read an RTP packet's payload and timestamp: the octets past the fixed header, the contributing source identifiers its count names, and the header extension where
 * its bit is set, up to the padding where its bit is set, whose last octet counts the padding's own octets. The version and the payload type are not read: a packet
 * reads the same whatever they say.
 *
 * @param packet - One RTP packet, its header included.
 *
 * @returns The payload, a view into the packet's own bytes with nothing copied, and the timestamp, or `null` for a packet too short for the header it describes or
 *          with no payload past it.
 */
export function readRtpPayload(packet: Buffer): { payload: Buffer; timestamp: number } | null {

  if(packet.length < RTP_FIXED_HEADER_LENGTH) {

    return null;
  }

  const first = packet.readUInt8(0);

  let start = RTP_FIXED_HEADER_LENGTH + ((first & RTP_CSRC_COUNT_MASK) * RTP_CSRC_LENGTH);

  // The extension's own header must stand inside the packet before its length is read.
  if(first & RTP_EXTENSION_BIT) {

    if(packet.length < (start + RTP_EXTENSION_HEADER_LENGTH)) {

      return null;
    }

    start += RTP_EXTENSION_HEADER_LENGTH + (packet.readUInt16BE(start + 2) * RTP_WORD_LENGTH);
  }

  const end = (first & RTP_PADDING_BIT) ? (packet.length - packet.readUInt8(packet.length - 1)) : packet.length;

  if(end <= start) {

    return null;
  }

  return { payload: packet.subarray(start, end), timestamp: packet.readUInt32BE(RTP_TIMESTAMP_OFFSET) };
}
