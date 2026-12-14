// A switch may finish before its durable selection arrives through the event stream.
export const switched = new Map<string, string>()
