//
//  MediaRequestUITests.swift
//  TeacherMinuteUITests
//
//  The teacher asks the student to turn on audio or video, and the student
//  answers: both of them, only the teacher, or no (LessonMediaRequest).
//
//  Like SessionTypeSwitchUITests this runs over the mock lesson harness
//  (`-uiTestSessionTypeSwitch`), never a real lesson — dispatch reaches real
//  teachers. `-uiTestMediaRequest` adds the row of buttons that play the other
//  side: the student's answers when this side is the teacher, the teacher's
//  asks when it is the student.
//
//  Everything is found by accessibility identifier, so the app's language does
//  not matter.
//

import XCTest

final class MediaRequestUITests: XCTestCase {

    private var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    private func launch(asTeacher: Bool) {
        app = XCUIApplication()
        app.launchArguments.append(contentsOf: ["-uiTestSessionTypeSwitch", "-uiTestMediaRequest"])
        if asTeacher { app.launchArguments.append("-uiTestBoardTeacher") }
        app.launch()
        XCTAssertTrue(button("session_type_change").waitForExistence(timeout: 30), "the lesson screen did not open")
    }

    // MARK: - The teacher's side

    /// Picking audio asks rather than switches; the student's yes switches.
    /// Then video from the media pill's camera, which the student lets only
    /// the teacher send.
    @MainActor
    func testTheTeacherAsksAndTheStudentAgrees() throws {
        launch(asTeacher: true)

        pickFromPicker("audio")
        assertWaitingForStudent()
        assertNoMicrophone("the lesson switched before the student answered")

        tap("uitest_student_answer_full")
        assertOutcomeShown()
        assertMicrophone()

        // In an audio lesson the camera button asks for video.
        tap("session_media_video")
        assertWaitingForStudent()
        XCTAssertFalse(button("session_camera_toggle").exists, "video started before the student answered")

        tap("uitest_student_answer_teacher_only")
        assertOutcomeShown()
        XCTAssertTrue(
            app.descendants(matching: .any)["session_video_panel"].waitForExistence(timeout: 10),
            "the teacher's video did not start"
        )
    }

    /// From a text lesson's media pill: the student says no, and the lesson
    /// stays text. A second ask is taken back before it is answered.
    @MainActor
    func testTheStudentDeclinesAndTheTeacherCancels() throws {
        launch(asTeacher: true)

        openMediaPill()
        tap("session_media_audio")
        assertWaitingForStudent()
        tap("uitest_student_answer_decline")
        assertOutcomeShown()
        assertNoMicrophone("a declined ask still switched the lesson")

        // The answer's line goes away on a tap.
        tap("chat_media_request_outcome")
        XCTAssertTrue(waitForDisappearance(button("chat_media_request_outcome")), "the answer's line stayed up")

        pickFromPicker("video")
        assertWaitingForStudent()
        tap("chat_media_request_pending")
        XCTAssertTrue(waitForDisappearance(button("chat_media_request_pending")), "the ask was not taken back")
        // A late answer to the ask taken back changes nothing.
        tap("uitest_student_answer_full")
        assertNoMicrophone("an answer to a cancelled ask switched the lesson")
    }

    // MARK: - The student's side

    /// The three answers: only the teacher for audio, both for video, then no.
    @MainActor
    func testTheStudentAnswersTheTeacher() throws {
        launch(asTeacher: false)

        tap("uitest_teacher_requests_audio")
        answer("media_request_teacher_only")
        assertMicrophone()

        tap("uitest_teacher_requests_video")
        answer("media_request_full")
        openMediaPill()
        XCTAssertTrue(button("session_camera_toggle").waitForExistence(timeout: 10), "video did not start")

        // Back down by the student's own choice, which needs nobody's leave.
        pickFromPicker("text")
        assertNoMicrophone("the student's own switch to text did not happen")

        tap("uitest_teacher_requests_audio")
        answer("media_request_decline")
        assertNoMicrophone("declining still switched the lesson")
    }

    /// The teacher takes the ask back while the student is still deciding.
    @MainActor
    func testTheTeacherTakesTheAskBack() throws {
        launch(asTeacher: false)

        tap("uitest_teacher_requests_video")
        XCTAssertTrue(button("media_request_full").waitForExistence(timeout: 10), "the student was not asked")
        tap("uitest_teacher_request_cancel")
        XCTAssertTrue(waitForDisappearance(button("media_request_full")), "the ask stayed up after it was taken back")
    }

    // MARK: - Steps

    @MainActor
    private func pickFromPicker(_ type: String) {
        let chip = button("session_type_\(type)")
        if !chip.exists {
            tap("session_type_change")
            XCTAssertTrue(chip.waitForExistence(timeout: 10), "the type picker did not open")
        }
        tap("session_type_\(type)")
        XCTAssertTrue(waitForDisappearance(chip), "the type picker stayed open after choosing \(type)")
    }

    @MainActor
    private func openMediaPill() {
        if button("session_media_close").exists { return }
        tap("session_media_options")
    }

    @MainActor
    private func answer(_ identifier: String) {
        let choice = button(identifier)
        XCTAssertTrue(choice.waitForExistence(timeout: 10), "the student was not asked")
        XCTAssertTrue(tapWhenHittable(choice), "could not answer \(identifier)")
        XCTAssertTrue(waitForDisappearance(choice), "the ask stayed up after answering")
    }

    @MainActor
    private func assertWaitingForStudent() {
        XCTAssertTrue(
            button("chat_media_request_pending").waitForExistence(timeout: 10),
            "the teacher is not told the ask went to the student"
        )
    }

    @MainActor
    private func assertOutcomeShown() {
        XCTAssertTrue(
            button("chat_media_request_outcome").waitForExistence(timeout: 10),
            "the teacher is not told the student's answer"
        )
        XCTAssertFalse(button("chat_media_request_pending").exists, "the ask still reads as waiting after the answer")
    }

    @MainActor
    private func assertMicrophone() {
        openMediaPill()
        XCTAssertTrue(button("session_mic_toggle").waitForExistence(timeout: 10), "audio did not start")
    }

    @MainActor
    private func assertNoMicrophone(_ message: String) {
        openMediaPill()
        // A text lesson's pill asks for audio rather than toggling a microphone.
        XCTAssertTrue(button("session_media_audio").waitForExistence(timeout: 10), message)
        XCTAssertFalse(button("session_mic_toggle").exists, message)
    }

    // MARK: - Helpers

    private func button(_ identifier: String) -> XCUIElement {
        app.buttons[identifier]
    }

    @MainActor
    private func tap(_ identifier: String) {
        XCTAssertTrue(tapWhenHittable(button(identifier)), "could not tap \(identifier)")
    }

    @MainActor
    private func tapWhenHittable(_ element: XCUIElement, timeout: TimeInterval = 15) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        repeat {
            if element.exists && element.isHittable {
                element.tap()
                return true
            }
            _ = XCTWaiter.wait(for: [expectation(description: "poll")], timeout: 0.5)
        } while Date() < deadline
        return false
    }

    private func waitForDisappearance(_ element: XCUIElement, timeout: TimeInterval = 10) -> Bool {
        let gone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: element)
        return XCTWaiter.wait(for: [gone], timeout: timeout) == .completed
    }
}
