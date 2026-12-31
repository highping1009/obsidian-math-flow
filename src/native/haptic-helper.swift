import AppKit
import Foundation

// Minimal macOS Force Touch haptic daemon for Obsidian Math Flow.
// Reads one pattern name per line on stdin ("alignment", "generic", "level")
// and fires NSHapticFeedbackManager with sub-millisecond latency.
setbuf(stdout, nil)

while let line = readLine() {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed == "quit" || trimmed == "exit" {
        break
    }
    let pattern: NSHapticFeedbackManager.FeedbackPattern
    switch trimmed {
    case "generic":
        pattern = .generic
    case "level":
        pattern = .levelChange
    default:
        pattern = .alignment
    }
    NSHapticFeedbackManager.defaultPerformer.perform(pattern, performanceTime: .now)
}
