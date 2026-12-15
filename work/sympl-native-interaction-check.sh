#!/bin/sh
set -eu
d="$(mktemp -d /tmp/sympl-native-ui.XXXXXX)"
trap 'rm -rf "$d"' EXIT
cp -R ios/Sources "$d/Sources"
mkdir "$d/UITests"
cat > "$d/Sources/Sympl/SymplApp.swift" <<'SWIFT'
import SwiftUI
import UIKit
@main struct SymplApp: App {
    @State private var session = VaultSession()
    var body: some Scene {
        WindowGroup {
            RootView().environment(session).preferredColorScheme(.dark).task {
                let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
                let store = VaultStore(root: root)
                do {
                    try FileManager.default.createDirectory(at: store.imagesDir, withIntermediateDirectories: true)
                    let image = UIGraphicsImageRenderer(size: CGSize(width: 750, height: 300)).image { context in
                        UIColor.systemTeal.setFill()
                        context.fill(CGRect(x: 0, y: 0, width: 750, height: 300))
                    }
                    try image.pngData()?.write(to: store.imagesDir.appendingPathComponent("img-pager.png"))
                    let tabs = ["First", "Second", "Third", "Fourth", "Fifth"].map { name in
                        let imageLine = name == "Second" ? "# yaml-image://img-pager?w=320\n" : ""
                        return VaultTab(id: name, title: name, content: "root: " + name + "\n" + imageLine +
                            String(repeating: "    field: Sample line for checking scrolling\n", count: 240),
                            createdAt: 1, updatedAt: 1)
                    }
                    try store.writeIndex(VaultIndex())
                    _ = try store.saveState(NoteState(documents: [
                        VaultDocument(id: "alpha", title: "Alpha", tabs: Array(tabs.prefix(4)),
                                      activeTabId: "First", createdAt: 1, updatedAt: 2),
                        VaultDocument(id: "beta", title: "Beta", tabs: Array(tabs.suffix(1)),
                                      activeTabId: "Fifth", createdAt: 1, updatedAt: 1)
                    ], activeDocumentId: "alpha"), baseHashes: [:], baseDocIds: [])
                    await session.open(root: root)
                } catch { fatalError(String(describing: error)) }
            }
        }
    }
}
SWIFT
cat > "$d/project.yml" <<'YAML'
name: SymplInteraction
options:
  deploymentTarget:
    iOS: "26.0"
settings:
  base:
    SWIFT_VERSION: "5.0"
    GENERATE_INFOPLIST_FILE: YES
targets:
  SymplInteraction:
    type: application
    platform: iOS
    sources: [Sources/Sympl]
    settings:
      base:
        PRODUCT_BUNDLE_IDENTIFIER: io.github.lactam6.sympl.nativepagercheck
        INFOPLIST_KEY_UILaunchScreen_Generation: YES
  UITests:
    type: bundle.ui-testing
    platform: iOS
    sources: [UITests]
    dependencies:
      - target: SymplInteraction
    settings:
      base:
        PRODUCT_BUNDLE_IDENTIFIER: io.github.lactam6.sympl.nativepagercheck.tests
schemes:
  SymplInteraction:
    build:
      targets:
        SymplInteraction: all
        UITests: [test]
    test:
      targets: [UITests]
YAML
cat > "$d/UITests/Interactions.swift" <<'SWIFT'
import XCTest
final class Interactions: XCTestCase {
    @MainActor
    func testNativePagerAndEditor() throws {
        let app = XCUIApplication()
        app.launch()
        let editor = app.textViews["YAML エディタ"]
        XCTAssertTrue(editor.waitForExistence(timeout: 8))
        XCTAssertEqual(editor.frame.maxY, app.frame.maxY, accuracy: 1)
        let left = app.coordinate(withNormalizedOffset: CGVector(dx: 0.48, dy: 0.40))
        let right = app.coordinate(withNormalizedOffset: CGVector(dx: 0.72, dy: 0.40))
        for selected in ["Second", "Third"] {
            right.press(forDuration: 0.02, thenDragTo: left, withVelocity: .fast, thenHoldForDuration: 0)
            XCTAssertTrue(app.buttons[selected].wait(for: \.isSelected, toEqual: true, timeout: 3))
            XCTAssertTrue((editor.value as? String)?.hasPrefix("root: " + selected) == true)
        }
        left.press(forDuration: 0.02, thenDragTo: right, withVelocity: .fast, thenHoldForDuration: 0)
        XCTAssertTrue(app.buttons["Second"].wait(for: \.isSelected, toEqual: true, timeout: 3))
        editor.swipeUp()
        XCTAssertTrue(app.buttons["Second"].isSelected)

        app.buttons["タブを横断して検索"].tap()
        XCTAssertTrue(app.textFields["タブを検索"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.buttons["ファイル"].isEnabled)
        app.buttons["検索を閉じる"].tap()
        XCTAssertFalse(app.textFields["タブを検索"].exists)

        app.buttons["新規タブ"].tap()
        let popup = app.alerts["新規タブ"]
        let field = popup.textFields["タブ名"]
        XCTAssertTrue(field.waitForExistence(timeout: 3))
        field.tap()
        let defaultName = try XCTUnwrap(field.value as? String)
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: defaultName.count) + "Named")
        popup.buttons["作成"].tap()
        XCTAssertTrue(app.buttons["Named"].waitForExistence(timeout: 3))
        if app.keyboards.firstMatch.exists {
            XCTAssertLessThanOrEqual(editor.frame.maxY, app.keyboards.firstMatch.frame.minY + 1)
        }
        app.typeText("key:\nchild")
        XCTAssertTrue((editor.value as? String)?.contains("key:\n    child") == true)
        app.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 6) + "dedent")
        XCTAssertTrue((editor.value as? String)?.contains("key:\ndedent") == true)
    }

    @MainActor
    func testDrawerReordersAndMovesTab() {
        let app = XCUIApplication()
        app.launch()
        let files = app.buttons["ファイル"]
        XCTAssertTrue(files.waitForExistence(timeout: 8))
        files.tap()
        let first = app.buttons["First"]
        let third = app.buttons["Third"]
        let fourth = app.buttons["Fourth"]
        let beta = app.buttons["Beta"]
        XCTAssertTrue(first.waitForExistence(timeout: 3))
        first.coordinate(withNormalizedOffset: CGVector(dx: 0.45, dy: 0.5)).press(
            forDuration: 0.7, thenDragTo: fourth.coordinate(withNormalizedOffset: CGVector(dx: 0.46, dy: 0.15)),
            withVelocity: .slow, thenHoldForDuration: 0.35
        )
        XCTAssertGreaterThan(first.frame.midY, third.frame.midY)
        XCTAssertLessThan(first.frame.midY, fourth.frame.midY)
        first.press(forDuration: 0.7, thenDragTo: beta, withVelocity: .slow, thenHoldForDuration: 0.35)
        XCTAssertTrue(app.buttons["Fifth"].waitForExistence(timeout: 3))
        XCTAssertGreaterThan(first.frame.midY, beta.frame.midY)

        // 一覧の外（下端の操作ボタン上）で離すと並びは変わらない。
        let second = app.buttons["Second"]
        let outside = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.97))
        third.coordinate(withNormalizedOffset: CGVector(dx: 0.46, dy: 0.5)).press(
            forDuration: 0.7, thenDragTo: outside, withVelocity: .slow, thenHoldForDuration: 0.35
        )
        XCTAssertGreaterThan(third.frame.midY, second.frame.midY)
        XCTAssertLessThan(third.frame.midY, fourth.frame.midY)
        XCTAssertTrue(app.buttons["新規ドキュメント"].exists)
    }
}
SWIFT
cd "$d"
xcodegen generate
xcodebuild test -scheme SymplInteraction -destination 'platform=iOS Simulator,id=18D04791-83D4-4305-84D8-B32CDF7BADEE' -derivedDataPath "$d/data" -resultBundlePath "$d/result" CODE_SIGNING_ALLOWED=NO > "$d/log" 2>&1 || { rg 'error:|failed|Checking|Press .*Drag|greater than|less than|equal to' "$d/log" | tail -90; exit 1; }
rg 'Executed|TEST SUCCEEDED|testNativePager|testDrawerReorder' "$d/log"
