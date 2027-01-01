import Foundation
import CoreServices

// Apple Event Manager preflight: askUserIfNeeded is false, so this does not
// prompt, send an Apple event, launch an app or change any permission.
// A not-running target or any other unrecognized OSStatus remains unknown.
var statuses: [String: OSStatus] = [:]
for bundle in ["com.google.Chrome", "com.apple.systemevents"] {
    let descriptor = NSAppleEventDescriptor(bundleIdentifier: bundle)
    statuses[bundle] = AEDeterminePermissionToAutomateTarget(
        descriptor.aeDesc, AEEventClass(typeWildCard), AEEventID(typeWildCard), false
    )
}
FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: statuses))
