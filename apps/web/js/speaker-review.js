const LABEL = /^Speaker (0|[1-9]\d*)$/;

export function validateSpeakerName(label, name) {
  if (typeof label !== 'string' || !LABEL.test(label)) {
    throw new Error('Use an anonymous label such as Speaker 0 or Speaker 1');
  }
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100 || /[\r\n]/.test(name)) {
    throw new Error('Enter a speaker name of at most 100 characters on one line');
  }
  return { label, name: name.trim() };
}

export function applySpeakerNames(transcript, names = {}) {
  if (typeof transcript !== 'string') throw new TypeError('Transcript must be text');
  return transcript.replace(/^(Speaker (?:0|[1-9]\d*))(?=\s*:)/gm,
    label => Object.hasOwn(names, label) ? names[label] : label);
}

export function formatSpeakerSegments(segments, names = {}) {
  if (!Array.isArray(segments)) throw new TypeError('Transcript segments must be an array');
  return segments.map(segment => {
    if (typeof segment.text !== 'string') throw new TypeError('Transcript segment text is required');
    const label = Number.isSafeInteger(segment.speaker) && segment.speaker >= 0
      ? `Speaker ${segment.speaker}` : null;
    const display = label && Object.hasOwn(names, label) ? names[label] : label;
    return display ? `${display}: ${segment.text}` : segment.text;
  }).join('\n');
}
