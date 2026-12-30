import Foundation
import Testing
@testable import ArdiaWeb

@Suite struct SessionHistoryTests {
  @Test func everySubsetOfBackAndForwardPreservesTheDisplayedEntry() throws {
    let urls = (0..<5).map { "https://example.com/\($0)" }
    for shown in urls.indices {
      let entries = urls.map { ["SessionHistoryEntryURL": $0] }
      let history: [String: Any] = ["SessionHistoryEntries": entries, "SessionHistoryCurrentIndex": shown]
      let root: [String: Any] = ["SessionHistory": history, "ProvisionalURL": urls[0]]
      let data = Data([0, 0, 0, 2]) + (try PropertyListSerialization.data(fromPropertyList: root, format: .binary, options: 0))
      for mask in 0..<32 {
        let removed = Set(urls.indices.filter { mask & (1 << $0) != 0 }.map { urls[$0] })
        let kept = urls.filter { $0 == urls[shown] || !removed.contains($0) }
        let result = try #require(SessionHistory.trimming(data) { removed.contains($1) })
        #expect(result.prefix(4) == data.prefix(4))
        let value = try PropertyListSerialization.propertyList(from: result.dropFirst(4), format: nil)
        let saved = try #require(value as? [String: Any])
        let list = try #require(saved["SessionHistory"] as? [String: Any])
        let pages = try #require(list["SessionHistoryEntries"] as? [[String: String]])
        #expect(pages.compactMap { $0["SessionHistoryEntryURL"] } == kept)
        #expect(list["SessionHistoryCurrentIndex"] as? Int == kept.firstIndex(of: urls[shown]))
        #expect((saved["ProvisionalURL"] == nil) == removed.contains(urls[0]))
      }
    }
    #expect(SessionHistory.trimming(Data([0, 0, 0, 2, 3])) { _, _ in false } == nil)
  }
}
