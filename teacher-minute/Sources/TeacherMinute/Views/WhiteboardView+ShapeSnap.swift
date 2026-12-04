import SwiftUI

/// Hold-to-snap: a pen stroke whose finger rests at the end for a moment turns
/// into the line, circle, triangle, rectangle, angle or √ it was aiming at, the
/// way shapes snap in Notes and Freeform.
///
/// It takes the rest, not the lift, so handwriting is never "corrected": a `0`
/// written on the board is not a circle and a `1` is not a line unless the
/// writer pauses on it. Once snapped, the shape stays put until the finger
/// lifts, and is committed like any other stroke, so the peer, the eraser and
/// the saved photo see nothing new.
extension WhiteboardView {
  /// How long the finger must rest before the stroke snaps.
  static let snapHoldNanoseconds: UInt64 = 500_000_000
  /// A resting finger still trembles. Movement within this many screen points
  /// of where it came to rest still counts as resting.
  static let snapHoldSlop: CGFloat = 6
  /// A new corner this close, in screen points, to a corner already on the
  /// board lands on it, so a triangle closes onto the line it was drawn from.
  static let snapJoinRadius: CGFloat = 16
  /// With "Always straighten", strokes smaller than this, in screen points,
  /// are writing, not shapes, and are left alone as the finger lifts.
  static let snapMinimumSize: CGFloat = 30
  /// A rest is a request to snap, so it straightens much smaller strokes: the
  /// bars of =, + and ÷, a small √ or <.
  static let snapHoldMinimumSize: CGFloat = 12
  /// How far, in screen points, a steady finger wanders off a straight line.
  /// It matters only for short strokes, whose own 6% allowance is smaller.
  static let snapTremble: CGFloat = 3

  /// Every movement of a pen stroke. Starts the rest timer again only when the
  /// finger has really moved, so a trembling finger still snaps.
  func notePenMoved(to viewPoint: CGPoint, viewSize: CGSize) {
    if let anchor = snapHoldAnchor,
       BoardShapeRecognizer.distance(anchor, viewPoint) <= Self.snapHoldSlop {
      return
    }
    snapHoldAnchor = viewPoint
    snapHoldGeneration &+= 1
    let generation = snapHoldGeneration
    Task { @MainActor in
      try? await Task.sleep(nanoseconds: Self.snapHoldNanoseconds)
      guard generation == snapHoldGeneration else { return }
      snapActiveStroke(viewSize: viewSize, minimumSize: Self.snapHoldMinimumSize)
    }
  }

  func snapActiveStroke(viewSize: CGSize, minimumSize: CGFloat) {
    guard selectedTool == .pen, !isMoveMode, !isPinching, !isDrawGestureBlocked,
          !isActiveStrokeSnapped, activeStroke.count > 2,
          viewSize.width > 0 else { return }
    let screenToBoard = viewport.width / viewSize.width
    let onBoard = strokes
      .filter { !locallyErasedIDs.contains($0.id) }
      .map { stroke in stroke.points.map { CGPoint(x: $0.x, y: $0.y) } }
    guard let shape = BoardShapeRecognizer.recognize(
      activeStroke,
      anchors: BoardShapeRecognizer.anchors(in: onBoard),
      joinRadius: Self.snapJoinRadius * screenToBoard,
      minimumSize: minimumSize * screenToBoard,
      tremble: Self.snapTremble * screenToBoard
    ) else { return }
    activeStroke = shape.points
    isActiveStrokeSnapped = true
    // Fires the board's `.sensoryFeedback`: a light tap on iOS and Android.
    snapFeedbackCount &+= 1
    trackShapeSnap(shape.kind)
  }

  /// With "Always straighten" on, the stroke snaps as the finger lifts, so
  /// there is no need to rest on it. A stroke already snapped by a rest, or
  /// one that is not a shape, is left as it is.
  func snapOnLiftIfAlways(viewSize: CGSize) {
    guard alwaysStraighten else { return }
    snapActiveStroke(viewSize: viewSize, minimumSize: Self.snapMinimumSize)
  }

  /// Forgets the stroke under way: any rest timer still running does nothing.
  func resetShapeSnap() {
    snapHoldGeneration &+= 1
    snapHoldAnchor = nil
    isActiveStrokeSnapped = false
  }

  func trackShapeSnap(_ kind: BoardShapeRecognizer.Kind) {
    viewModel.boardShapeSnapped(kind: "\(kind)")
  }
}
