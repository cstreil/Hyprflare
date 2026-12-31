/** RFC 2047 decoding shared with the Gmail Takeout parser (which stays runtime-free). */
export { decodeEncodedWords, decodeEncodedWordsWithStatus, type DecodedHeaderValue } from "@/lib/import/gmail-takeout-utils";
