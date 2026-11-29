//
//  WhiteboardZoomUITests.swift
//  TeacherMinuteUITests
//
//  Zooming the lesson board, on the mock lesson (`-uiTestSessionTypeSwitch`,
//  so no question is ever sent).
//
//   - − and + step the zoom from 100% (the board as it opens) out to 25% and
//     back, and each disables at its limit.
//   - A pinch zooms too, and never past 25% or 100%.
//   - Drawing and erasing still work while zoomed out.
//

import XCTest

final class WhiteboardZoomUITests: XCTestCase {

    private var app: XCUIApplication!
    /// The board's frame, taken while it is empty: once strokes are drawn the
    /// identifier also matches them.
    private var canvasFrame: CGRect = .zero

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    @MainActor
    func testButtonsStepBetweenFullAndQuarterSize() throws {
        openBoard()
        XCTAssertEqual(zoomLevel, "100%")
        XCTAssertFalse(button("whiteboard_zoom_in").isEnabled, "+ was enabled at 100%")
        XCTAssertTrue(button("whiteboard_zoom_out").isEnabled, "− was disabled at 100%")

        tap("whiteboard_zoom_out")
        XCTAssertEqual(zoomLevel, "71%")
        tap("whiteboard_zoom_out")
        XCTAssertEqual(zoomLevel, "50%")
        tap("whiteboard_zoom_out")
        tap("whiteboard_zoom_out")
        XCTAssertEqual(zoomLevel, "25%")
        XCTAssertFalse(button("whiteboard_zoom_out").isEnabled, "− was enabled at 25%")
        XCTAssertTrue(button("whiteboard_zoom_in").isEnabled, "+ was disabled at 25%")
        keep("25%")

        for _ in 0..<4 { tap("whiteboard_zoom_in") }
        XCTAssertEqual(zoomLevel, "100%")
        XCTAssertFalse(button("whiteboard_zoom_in").isEnabled, "+ was enabled back at 100%")
    }

    @MainActor
    func testPinchZoomsWithinLimits() throws {
        openBoard()
        canvas.pinch(withScale: 2.5, velocity: 1)
        XCTAssertEqual(zoomLevel, "100%", "a pinch zoomed in past the opening view")

        canvas.pinch(withScale: 0.6, velocity: -1)
        let zoomed = zoomLevel
        XCTAssertNotEqual(zoomed, "100%", "a pinch did not zoom out")
        keep("pinched to \(zoomed)")

        // One synthetic pinch cannot close its fingers far enough to reach
        // 25%, so several are needed; together they would go well past it.
        for _ in 0..<4 { canvas.pinch(withScale: 0.6, velocity: -1) }
        XCTAssertEqual(zoomLevel, "25%", "pinches did not stop at 25%")
    }

    @MainActor
    func testDrawingAndErasingWhileZoomedOut() throws {
        openBoard()
        tap("uitest_peer_draw")
        XCTAssertTrue(waitForStrokes(1), "the other side's line never reached the board")
        tap("whiteboard_zoom_out")
        tap("whiteboard_zoom_out")
        XCTAssertEqual(zoomLevel, "50%")

        drag(fromX: 0.3, fromY: 0.5, toX: 0.7, toY: 0.5)
        XCTAssertTrue(waitForStrokes(2), "no stroke was drawn while zoomed out")
        keep("drawn at 50%")

        tap("whiteboard_tool_eraser")
        drag(fromX: 0.5, fromY: 0.4, toX: 0.52, toY: 0.6)
        XCTAssertTrue(waitForStrokes(1), "the eraser did not rub out a stroke while zoomed out")

        tap("whiteboard_tool_pen")
        drag(fromX: 0.4, fromY: 0.45, toX: 0.6, toY: 0.55)
        XCTAssertTrue(waitForStrokes(2), "the pen did not draw after the eraser")
        tap("whiteboard_zoom_in")
        tap("whiteboard_zoom_in")
        XCTAssertEqual(zoomLevel, "100%")
        keep("back at 100%")
    }

    // MARK: - Helpers

    @MainActor
    private func openBoard() {
        app = XCUIApplication()
        app.launchArguments.append(contentsOf: ["-uiTestSessionTypeSwitch", "-uiTestBoardTeacher"])
        app.launch()
        tap("session_tab_board")
        XCTAssertTrue(canvas.waitForExistence(timeout: 10), "the board did not open")
        canvasFrame = canvas.frame
    }

    private var canvas: XCUIElement { app.descendants(matching: .any)["whiteboard_canvas"].firstMatch }

    private var zoomLevel: String {
        app.staticTexts["whiteboard_zoom_level"].label
    }

    private var strokeCount: Int {
        Int(app.staticTexts["uitest_board_stroke_count"].label) ?? -1
    }

    @MainActor
    private func waitForStrokes(_ count: Int) -> Bool {
        let deadline = Date().addingTimeInterval(5)
        while Date() < deadline {
            if strokeCount == count { return true }
            usleep(200_000)
        }
        return false
    }

    /// A drag in the board, measured from the window so the canvas's own
    /// accessibility frame plays no part, and slow enough that the board's pan
    /// recognizer sees the finger move.
    @MainActor
    private func drag(fromX: CGFloat, fromY: CGFloat, toX: CGFloat, toY: CGFloat) {
        let frame = canvasFrame
        let origin = app.windows.firstMatch.coordinate(withNormalizedOffset: .zero)
        let start = origin.withOffset(CGVector(dx: frame.minX + frame.width * fromX, dy: frame.minY + frame.height * fromY))
        let end = origin.withOffset(CGVector(dx: frame.minX + frame.width * toX, dy: frame.minY + frame.height * toY))
        start.press(forDuration: 0.05, thenDragTo: end, withVelocity: 200, thenHoldForDuration: 0.05)
    }

    private func button(_ id: String) -> XCUIElement { app.buttons[id] }

    @MainActor
    private func tap(_ id: String) {
        let element = button(id)
        XCTAssertTrue(element.waitForExistence(timeout: 30), "no \(id)")
        element.tap()
    }

    @MainActor
    private func keep(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
