import SwiftUI
#if canImport(UIKit) && !os(Android)
import UIKit
#endif

enum DrawingTool: CaseIterable, Hashable {
  case pen, line, triangle, circle, rectangle, eraser

  var iconName: String {
	switch self {
	case .pen: return "pencil"
	case .line: return "line.diagonal"
	case .triangle: return "triangle"
	case .circle: return "circle"
	case .rectangle: return "square"
	case .eraser: return "eraser"
	}
  }

  /// Bundled art for tools SF Symbols cannot draw on Android, where icons are
  /// glyphs and there is no eraser glyph.
  var bundledImageName: String? {
	self == .eraser ? "brand-eraser" : nil
  }
}

enum ClearDialogReason {
  case local, remote
}

/// Who drew a stroke decides its color, so both sides read the same board at a
/// glance: the teacher writes in blue, the student in ink (black on light,
/// white on dark).
///
/// Nothing about the color travels over the wire. A stroke is either `isMine`
/// or the peer's, and each side already knows its own role, so the two devices
/// derive the same answer from what they each already have.
enum BoardAuthor: Equatable {
  case teacher, student

  func color(theme: AppTheme) -> Color {
	switch self {
	case .teacher: return theme.penTeacher
	case .student: return theme.penStudent
	}
  }

  /// A session has exactly two seats, so anyone who is not the student is the
  /// teacher. Reading an unknown role as teacher keeps a board usable if one
  /// ever arrives empty.
  static func own(role: String) -> BoardAuthor {
	role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "student" ? .student : .teacher
  }

  /// The other seat.
  var peer: BoardAuthor {
	switch self {
	case .teacher: return .student
	case .student: return .teacher
	}
  }
}

struct WhiteboardView: View {
  let viewModel: any ChatSessionViewModeling
  static let logicalSize = CGSize(width: 2000, height: 2000)
  /// Zoom is measured against the board as it opens (`baseViewportSize`):
  /// 100% is that view and the closest the board comes; zooming out goes down
  /// to 25%, a window four times as wide and four times as tall.
  static let openingZoom: CGFloat = 1.0
  static let minZoom: CGFloat = 0.25
  static let maxZoom: CGFloat = WhiteboardView.openingZoom
  /// One press of + or −. Two presses halve or double the zoom, so 100%, 50%
  /// and 25% are each a whole number of presses away.
  static let zoomStep: CGFloat = 1.41421356
  /// Pinches and repeated steps drift by fractions; a zoom this close to a
  /// limit counts as being at it.
  static let zoomTolerance: CGFloat = 0.01
  
  let strokes: [BoardStroke]
  let revision: String
  let onStrokeFinished: ([CGPoint]) -> Void
  let onClear: () -> Void
  let onEraseStrokes: ([String]) -> Void
  let onViewportChanged: (CGRect) -> Void
  let peerViewport: CGRect?
  let role: String
  @Binding var isMaximized: Bool
  
  @State var activeStroke: [CGPoint] = []
  @State var shapeStartLogical: CGPoint?
  @State var viewport: CGRect = CGRect(origin: .zero, size: WhiteboardView.logicalSize)
  @State var viewportInitialized = false
  /// The viewport size at 100%: what the board shows when it opens.
  @State var baseViewportSize: CGSize = WhiteboardView.logicalSize
  @State var zoom: CGFloat = WhiteboardView.openingZoom
  /// Android's pinch reports magnification since it began, not per step.
  @State var lastPinchMagnification: CGFloat = 1
  /// A pinch is under way (Android), so the finger that touched first and
  /// started a stroke is not drawing.
  @State var isPinching = false
  @State var isMoveMode = false
  @State var lastMoveDragTranslation: CGSize = .zero
  @State var selectedTool: DrawingTool = .pen
  @State var isClearDialogPresented = false
  @State var clearDialogReason: ClearDialogReason = .local
  @State var localClearInitiated = false
  @State var pendingClearSnapshot: [BoardStroke] = []
  @State var isAskToDrawPresented = false
  /// The gesture under way began without leave to draw, so none of it draws.
  @State var isDrawGestureBlocked = false
  /// Strokes this side has rubbed out, so their removal is not mistaken for
  /// the other side clearing the board.
  @State var locallyErasedIDs: Set<String> = []
  /// Where the pen came to rest, in screen points (hold-to-snap).
  @State var snapHoldAnchor: CGPoint?
  /// Bumped on every real movement, so only the last rest timer may snap.
  @State var snapHoldGeneration = 0
  /// The pen stroke under way has become a shape and stays one until lift.
  @State var isActiveStrokeSnapped = false
  /// Set in Settings → Preferences: every pen stroke snaps as the finger
  /// lifts, with no need to rest on it.
  @AppStorage(SessionPreferences.boardAlwaysStraightenKey) var alwaysStraighten = false
  /// Counts snaps; each change gives the light tap of `.sensoryFeedback`.
  @State var snapFeedbackCount = 0

  @Environment(\.horizontalSizeClass) var hSizeClass
  @Environment(\.colorScheme) var colorScheme
  
  init(
	viewModel: any ChatSessionViewModeling,
	strokes: [BoardStroke],
	revision: String,
	onStrokeFinished: @escaping ([CGPoint]) -> Void,
	onClear: @escaping () -> Void,
	onEraseStrokes: @escaping ([String]) -> Void = { _ in },
	onViewportChanged: @escaping (CGRect) -> Void = { _ in },
	peerViewport: CGRect? = nil,
	isMaximized: Binding<Bool> = .constant(false),
	role: String = "teacher"
  ) {
	self.viewModel = viewModel
	self.strokes = strokes
	self.revision = revision
	self.onStrokeFinished = onStrokeFinished
	self.onClear = onClear
	self.onEraseStrokes = onEraseStrokes
	self.onViewportChanged = onViewportChanged
	self.peerViewport = peerViewport
	self._isMaximized = isMaximized
	self.role = role
  }
  
  var theme: AppTheme { AppTheme(colorScheme: colorScheme) }
  var isCompact: Bool { hSizeClass != .regular }

  var myAuthor: BoardAuthor { .own(role: role) }
  var peerAuthor: BoardAuthor { myAuthor.peer }
  var isTeacher: Bool { myAuthor == .teacher }

  /// Wiping shared work is the teacher's call: a student who clears mid-lesson
  /// destroys the explanation they asked for, and the other side only finds out
  /// afterwards.
  var canClearBoard: Bool { isTeacher }

  /// The eraser follows the same line as Clear: the teacher may rub out
  /// anything on the board, the student only what they drew themselves.
  func canErase(_ stroke: BoardStroke) -> Bool {
	isTeacher || stroke.isMine
  }

  /// How close, in screen points, the finger must pass to a stroke to rub it
  /// out — about a fingertip, so a stroke is caught without precise aim.
  static let eraserRadius: CGFloat = 14

  /// Rubs out every stroke the finger passes over. A stroke goes whole: the
  /// board is made of strokes, and half a stroke has no meaning to the peer.
  func erase(at viewPoint: CGPoint, viewSize: CGSize) {
	guard viewSize.width > 0 else { return }
	let logical = viewToLogical(viewPoint, viewSize: viewSize)
	let radius = Self.eraserRadius * viewport.width / viewSize.width
	let hits = strokes
	  .filter { !locallyErasedIDs.contains($0.id) && canErase($0) }
	  .filter { Self.stroke($0.points, passesWithin: radius, of: logical) }
	  .map(\.id)
	guard !hits.isEmpty else { return }
	locallyErasedIDs.formUnion(hits)
	onEraseStrokes(hits)
  }

  static func stroke(_ points: [BoardPoint], passesWithin radius: CGFloat, of point: CGPoint) -> Bool {
	let limit = Double(radius * radius)
	guard let first = points.first else { return false }
	if points.count == 1 {
	  let dx = first.x - Double(point.x), dy = first.y - Double(point.y)
	  return dx * dx + dy * dy <= limit
	}
	for index in 1..<points.count {
	  if squaredDistance(from: point, toSegment: points[index - 1], points[index]) <= limit { return true }
	}
	return false
  }

  static func squaredDistance(from point: CGPoint, toSegment a: BoardPoint, _ b: BoardPoint) -> Double {
	let px = Double(point.x), py = Double(point.y)
	let dx = b.x - a.x, dy = b.y - a.y
	let lengthSquared = dx * dx + dy * dy
	var t = 0.0
	if lengthSquared > 0 {
	  t = max(0, min(1, ((px - a.x) * dx + (py - a.y) * dy) / lengthSquared))
	}
	let cx = a.x + t * dx - px, cy = a.y + t * dy - py
	return cx * cx + cy * cy
  }

  /// True when the strokes that vanished look like the other side wiping the
  /// board, not strokes rubbed out: more than one went at once, none of them
  /// to this side's eraser.
  func isRemoteClear(from oldStrokes: [BoardStroke], to newStrokes: [BoardStroke]) -> Bool {
	guard !oldStrokes.isEmpty, newStrokes.isEmpty else { return false }
	let vanished = oldStrokes.map(\.id).filter { !locallyErasedIDs.contains($0) }
	return vanished.count > 1
  }

  var clearDialogTitle: String {
	switch clearDialogReason {
	case .local:
	  return viewModel.clearBoardTitle
	case .remote:
	  return viewModel.peerClearedBoardTitle
	}
  }

  /// A local clear is the user's own destructive action, so it offers a save
  /// first and a plain Clear second. A remote clear has already happened —
  /// there is nothing to confirm, only the chance to keep a copy.
  var clearDialogActions: [AppDialogAction] {
	switch clearDialogReason {
	case .local:
	  return [
		AppDialogAction(viewModel.saveAsPhotoAndClearLabel) {
		  saveBoardAsPhoto()
		  performClear()
		},
		AppDialogAction(viewModel.clearLabel, kind: .destructive) {
		  performClear()
		},
		AppDialogAction(viewModel.cancelLabel, kind: .cancel)
	  ]
	case .remote:
	  return [
		AppDialogAction(viewModel.saveAsPhotoLabel) {
		  saveBoardAsPhoto(strokesToSave: pendingClearSnapshot)
		  pendingClearSnapshot = []
		},
		AppDialogAction(viewModel.dismissLabel, kind: .cancel) {
		  pendingClearSnapshot = []
		}
	  ]
	}
  }

  /// Asked when the student tries to draw without leave: whether to ask the
  /// teacher, or, with an ask already out, that it is still waiting.
  var askToDrawTitle: String {
	viewModel.boardDrawRequestState == .pending ? viewModel.awaitingDrawApprovalTitle : viewModel.askToDrawTitle
  }

  var askToDrawMessage: String {
	viewModel.boardDrawRequestState == .pending ? viewModel.awaitingDrawApprovalMessage : viewModel.askToDrawMessage
  }

  var askToDrawActions: [AppDialogAction] {
	if viewModel.boardDrawRequestState == .pending {
	  return [AppDialogAction(viewModel.okLabel)]
	}
	return [
	  AppDialogAction(viewModel.askToDrawLabel) {
		viewModel.requestBoardDrawPermission()
	  },
	  AppDialogAction(viewModel.cancelLabel, kind: .cancel)
	]
  }

  /// A stroke starts only with leave to draw. Without it the student is asked
  /// whether to request it, and the rest of the gesture draws nothing.
  func mayStartStroke() -> Bool {
	guard !viewModel.canDrawOnBoard else { return true }
	isDrawGestureBlocked = true
	// With the lesson over, or either side cut off, there is nobody to ask:
	// the banner above says why, and an ask would only sit waiting.
	isAskToDrawPresented = viewModel.isBoardDrawAskAvailable
	return false
  }

  func usesScrollableViewport(viewSize: CGSize) -> Bool {
	guard viewSize.width > 0, viewSize.height > 0 else { return isCompact }
	let shortSide = min(viewSize.width, viewSize.height)
	return isCompact || shortSide < 700
  }
  
  var logicalBounds: CGRect {
	let base = CGRect(origin: .zero, size: Self.logicalSize)
	guard let peerViewport else { return base }
	return base.union(peerViewport)
  }

  // MARK: - Following the peer

  /// Padding around a bare stroke, in logical units. A straight line has zero
  /// height, so without it the box below would have no area to compare.
  static let peerFocusPadding: CGFloat = 60

  /// Where the peer is working: the box around the last stroke they drew, or,
  /// until they have drawn anything, the part of the board they are looking at.
  var peerFocusRect: CGRect? {
	if let stroke = strokes.last(where: { !$0.isMine }),
	   let box = Self.boundingBox(of: stroke.points) {
	  return box.insetBy(dx: -Self.peerFocusPadding, dy: -Self.peerFocusPadding)
	}
	return peerViewport
  }

  /// True once the peer's work has drifted far enough out of the visible window
  /// that hunting for it by hand is the slow part of following a lesson.
  ///
  /// The overlap is measured against whichever rect is smaller, so a peer on
  /// iPad — whose viewport is the whole board — counts as on-screen while this
  /// side is anywhere inside it.
  var isPeerOffscreen: Bool {
	guard let focus = peerFocusRect, viewport.width > 0, viewport.height > 0 else { return false }
	let shared = focus.intersection(viewport)
	guard !shared.isNull else { return true }
	let smaller = min(focus.width * focus.height, viewport.width * viewport.height)
	guard smaller > 0 else { return true }
	return (shared.width * shared.height) / smaller < 0.5
  }

  /// Rotation for an up-pointing arrow so that it aims at the peer's work.
  var peerDirectionAngle: Double {
	guard let focus = peerFocusRect else { return 0 }
	let dx = focus.midX - viewport.midX
	let dy = focus.midY - viewport.midY
	return atan2(Double(dy), Double(dx)) + .pi / 2
  }

  /// Re-centres on the peer without changing zoom: the point is to arrive where
  /// they are writing, still reading the board at the size you chose.
  func jumpToPeer() {
	guard let focus = peerFocusRect else { return }
	viewport = clampedViewport(CGRect(
	  x: focus.midX - viewport.width / 2,
	  y: focus.midY - viewport.height / 2,
	  width: viewport.width,
	  height: viewport.height
	))
	onViewportChanged(viewport)
  }

  static func boundingBox(of points: [BoardPoint]) -> CGRect? {
	guard let first = points.first else { return nil }
	var minX = first.x, maxX = first.x, minY = first.y, maxY = first.y
	for point in points.dropFirst() {
	  minX = min(minX, point.x)
	  maxX = max(maxX, point.x)
	  minY = min(minY, point.y)
	  maxY = max(maxY, point.y)
	}
	return CGRect(x: minX, y: minY, width: maxX - minX, height: maxY - minY)
  }
  
  var body: some View {
	VStack(alignment: .leading, spacing: 6) {
	  header

	  GeometryReader { proxy in
		canvas(viewSize: proxy.size)
		  .onAppear { initializeViewportIfNeeded(viewSize: proxy.size) }
		  .onChange(of: proxy.size) { _, newSize in
			initializeViewportIfNeeded(viewSize: newSize, force: true)
		  }
	  }
	  .padding(.horizontal, isMaximized ? 0 : 4)
	  .padding(.bottom, isMaximized ? 0 : 6)
	}
	.padding(.top, isMaximized ? 0 : 10)
	.background(theme.cardBackground.opacity(0.35))
	.appDialog(
	  clearDialogTitle,
	  isPresented: $isClearDialogPresented,
	  actions: clearDialogActions
	)
	.appDialog(
	  askToDrawTitle,
	  isPresented: $isAskToDrawPresented,
	  message: askToDrawMessage,
	  actions: askToDrawActions
	)
	.onChange(of: viewModel.isBoardDrawAskAvailable) { _, isAvailable in
	  if !isAvailable { isAskToDrawPresented = false }
	}
	.onChange(of: strokes) { oldStrokes, newStrokes in
	  if !oldStrokes.isEmpty && newStrokes.isEmpty {
		if localClearInitiated {
		  localClearInitiated = false
		} else if isRemoteClear(from: oldStrokes, to: newStrokes) {
		  pendingClearSnapshot = oldStrokes
		  clearDialogReason = .remote
		  isClearDialogPresented = true
		}
	  }
	  // A stroke back on the board was not erased after all (the write was
	  // refused), so the eraser may take it again.
	  locallyErasedIDs.subtract(newStrokes.map(\.id))
	}
	.trackScreen(AnalyticsScreen.whiteboard)
  }

  var header: some View {
	HStack(spacing: 4) {
	  ForEach(DrawingTool.allCases, id: \.self) { tool in
		toolButton(tool)
	  }

	  Spacer()

	  if isCompact || isZoomedIn {
		Button {
		  trackTap("whiteboard_move_mode")
		  activeStroke.removeAll()
		  shapeStartLogical = nil
		  resetShapeSnap()
		  lastMoveDragTranslation = .zero
		  isMoveMode.toggle()
		} label: {
		  PlatformIcon(
			systemName: "hand.raised.fill",
			size: 14,
			weight: .semibold,
			color: isMoveMode ? theme.onAccentText : theme.primaryText
		  )
		  .frame(width: 28, height: 28)
		  .background(isMoveMode ? theme.accent : Color.clear)
		  .clipShape(Circle())
		}
		.buttonStyle(.plain)
		.accessibilityIdentifier("whiteboard_move_mode")
	  }

	  if isCompact {
		Button {
		  trackTap("whiteboard_maximize")
		  isMaximized.toggle()
		} label: {
		  PlatformIcon(
			systemName: isMaximized ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right",
			size: 14,
			weight: .semibold,
			color: theme.primaryText
		  )
		  .frame(width: 28, height: 28)
		}
		.buttonStyle(.plain)
	  }

	  if canClearBoard {
		Button {
		  trackTap("whiteboard_clear")
		  clearDialogReason = .local
		  isClearDialogPresented = true
		} label: {
		  PlatformIcon(
			systemName: "trash",
			size: 14,
			weight: .semibold,
			color: theme.accent
		  )
		  .frame(width: 28, height: 28)
		}
		.buttonStyle(.plain)
	  }
	}
	.padding(.horizontal, 12)
  }

  /// Only worth offering where the board can actually pan — on a regular size
  /// class the whole board is already on screen.
  @ViewBuilder
  func jumpToPeerButton(viewSize: CGSize) -> some View {
	if canPan(viewSize: viewSize), isPeerOffscreen {
	  Button(action: { trackTap("whiteboard_jump_to_peer"); jumpToPeer() }) {
		HStack(spacing: 6) {
		  PlatformIcon(
			systemName: "arrow.up",
			size: 12,
			weight: .bold,
			color: theme.onAccentText
		  )
		  .rotationEffect(.radians(peerDirectionAngle))

		  Text(viewModel.seeOtherSideLabel)
			.font(.system(size: 12, weight: .semibold))
			.foregroundStyle(theme.onAccentText)
		}
		.padding(.horizontal, 12)
		.padding(.vertical, 8)
		.background(theme.accent)
		.clipShape(Capsule())
	  }
	  .buttonStyle(.plain)
	  .padding(12)
	}
  }

  /// Closer than the board opens, so the board is bigger than the window onto
  /// it even on iPad.
  var isZoomedIn: Bool { zoom > Self.openingZoom + Self.zoomTolerance }
  /// Farther out than the board opens, so its edges may be on screen.
  var isZoomedOut: Bool { zoom < Self.openingZoom - Self.zoomTolerance }
  var canZoomIn: Bool { zoom < Self.maxZoom - Self.zoomTolerance }
  var canZoomOut: Bool { zoom > Self.minZoom + Self.zoomTolerance }

  var zoomControls: some View {
	HStack(spacing: 0) {
	  Button {
		trackTap("whiteboard_zoom_out")
		zoomByStep(zoomingIn: false)
	  } label: {
		PlatformIcon(
		  systemName: "minus",
		  size: 14,
		  weight: .bold,
		  color: canZoomOut ? theme.primaryText : theme.secondaryText.opacity(0.45)
		)
		.frame(width: 32, height: 32)
	  }
	  .buttonStyle(.plain)
	  .disabled(!canZoomOut)
	  .accessibilityLabel(Text(viewModel.boardZoomOutLabel))
	  .accessibilityIdentifier("whiteboard_zoom_out")

	  Text(viewModel.boardZoomText(for: Double(zoom)))
		.font(.system(size: 11, weight: .semibold))
		.foregroundStyle(theme.secondaryText)
		.frame(width: 38)
		.accessibilityIdentifier("whiteboard_zoom_level")

	  Button {
		trackTap("whiteboard_zoom_in")
		zoomByStep(zoomingIn: true)
	  } label: {
		PlatformIcon(
		  systemName: "plus",
		  size: 14,
		  weight: .bold,
		  color: canZoomIn ? theme.primaryText : theme.secondaryText.opacity(0.45)
		)
		.frame(width: 32, height: 32)
	  }
	  .buttonStyle(.plain)
	  .disabled(!canZoomIn)
	  .accessibilityLabel(Text(viewModel.boardZoomInLabel))
	  .accessibilityIdentifier("whiteboard_zoom_in")
	}
	.padding(.horizontal, 2)
	.background(theme.cardBackground.opacity(0.92))
	.clipShape(Capsule())
	.overlay(Capsule().stroke(theme.controlBorder, lineWidth: 1))
	.padding(12)
  }

  func toolButton(_ tool: DrawingTool) -> some View {
	let isActive = selectedTool == tool && !isMoveMode
	return Button {
	  trackTap("whiteboard_tool", detail: "\(tool)")
	  selectedTool = tool
	  activeStroke.removeAll()
	  shapeStartLogical = nil
	  resetShapeSnap()
	  if isMoveMode {
		isMoveMode = false
		lastMoveDragTranslation = .zero
	  }
	} label: {
	  toolIcon(tool, color: isActive ? theme.onAccentText : theme.primaryText)
	  .frame(width: 28, height: 28)
	  .background(isActive ? theme.accent : Color.clear)
	  .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
	}
	.buttonStyle(.plain)
	.accessibilityIdentifier("whiteboard_tool_\(tool)")
  }

  @ViewBuilder
  func toolIcon(_ tool: DrawingTool, color: Color) -> some View {
	if let name = tool.bundledImageName {
	  Image(name, bundle: .module)
		.renderingMode(.template)
		.resizable()
		.foregroundStyle(color)
		.frame(width: 16, height: 16)
	} else {
	  PlatformIcon(systemName: tool.iconName, size: 14, weight: .semibold, color: color)
	}
  }

  func performClear() {
	activeStroke.removeAll()
	shapeStartLogical = nil
	resetShapeSnap()
	localClearInitiated = true
	onClear()
  }

  func author(of stroke: BoardStroke) -> BoardAuthor {
	stroke.isMine ? myAuthor : peerAuthor
  }

  func colorForStroke(_ stroke: BoardStroke) -> Color {
	author(of: stroke).color(theme: theme)
  }

  func saveBoardAsPhoto(strokesToSave: [BoardStroke]? = nil) {
#if canImport(UIKit) && !os(Android)
	let renderSize = CGSize(width: 1080, height: 1080)
	let background = theme.cardBackground
	let logical = Self.logicalSize
	let strokesSnapshot = strokesToSave ?? strokes
	let currentTheme = theme
	let mine = myAuthor
	let theirs = peerAuthor

	let snapshot = ZStack {
	  background
	  ForEach(strokesSnapshot.indices, id: \.self) { idx in
		let stroke = strokesSnapshot[idx]
		let strokeColor = (stroke.isMine ? mine : theirs).color(theme: currentTheme)
		Path { path in
		  let pts = stroke.points.map { p in
			CGPoint(
			  x: p.x * renderSize.width / logical.width,
			  y: p.y * renderSize.height / logical.height
			)
		  }
		  guard let first = pts.first else { return }
		  path.move(to: first)
		  for pt in pts.dropFirst() { path.addLine(to: pt) }
		}
		.stroke(strokeColor, style: StrokeStyle(lineWidth: 3, lineCap: .round, lineJoin: .round))
	  }
	}
	.frame(width: renderSize.width, height: renderSize.height)

	let renderer = ImageRenderer(content: snapshot)
	renderer.scale = UIScreen.main.scale
	if let image = renderer.uiImage {
	  UIImageWriteToSavedPhotosAlbum(image, nil, nil, nil)
	}
#endif
  }

  func shapePoints(from start: CGPoint, to end: CGPoint, tool: DrawingTool) -> [CGPoint] {
	switch tool {
	case .pen, .line, .eraser:
	  return [start, end]
	case .rectangle:
	  return [
		start,
		CGPoint(x: end.x, y: start.y),
		end,
		CGPoint(x: start.x, y: end.y),
		start
	  ]
	case .triangle:
	  let midX = (start.x + end.x) / 2
	  return [
		CGPoint(x: midX, y: start.y),
		CGPoint(x: end.x, y: end.y),
		CGPoint(x: start.x, y: end.y),
		CGPoint(x: midX, y: start.y)
	  ]
	case .circle:
	  let cx = (start.x + end.x) / 2
	  let cy = (start.y + end.y) / 2
	  let rx = abs(end.x - start.x) / 2
	  let ry = abs(end.y - start.y) / 2
	  let segments = 48
	  var points: [CGPoint] = []
	  for i in 0...segments {
		let theta = Double(i) * 2 * .pi / Double(segments)
		points.append(CGPoint(
		  x: cx + rx * CGFloat(cos(theta)),
		  y: cy + ry * CGFloat(sin(theta))
		))
	  }
	  return points
	}
  }
  
  @ViewBuilder
  func canvas(viewSize: CGSize) -> some View {
	ZStack {
	  theme.cardBackground

	  if strokes.isEmpty && activeStroke.isEmpty {
		VStack(spacing: 8) {
		  PlatformIcon(systemName: "pencil", size: 22, weight: .semibold, color: theme.secondaryText)
		  Text(viewModel.boardHintText)
			.font(.system(size: 12))
			.foregroundStyle(theme.secondaryText)
		  Text(alwaysStraighten ? viewModel.boardAutoSnapHintText : viewModel.boardSnapHintText)
			.font(.system(size: 12))
			.foregroundStyle(theme.secondaryText)
			.multilineTextAlignment(.center)
			.padding(.horizontal, 24)
		}
	  }

	  ForEach(strokes.indices, id: \.self) { index in
		Path { path in
		  let points = strokes[index].points
			.map { CGPoint(x: $0.x, y: $0.y) }
			.map { logicalToView($0, viewSize: viewSize) }
		  guard let first = points.first else { return }
		  path.move(to: first)
		  for point in points.dropFirst() {
			path.addLine(to: point)
		  }
		}
		.stroke(colorForStroke(strokes[index]), style: StrokeStyle(lineWidth: 3, lineCap: .round, lineJoin: .round))
	  }

	  if !activeStroke.isEmpty {
		Path { path in
		  let points = activeStroke.map { logicalToView($0, viewSize: viewSize) }
		  guard let first = points.first else { return }
		  path.move(to: first)
		  for point in points.dropFirst() {
			path.addLine(to: point)
		  }
		}
		.stroke(myAuthor.color(theme: theme), style: StrokeStyle(lineWidth: 3, lineCap: .round, lineJoin: .round))
	  }

	  // Zoomed out, the window reaches past the board: its edge shows where
	  // the other side can see.
	  if isZoomedOut {
		Path { path in
		  for edge in visibleBoardEdges(viewSize: viewSize) {
			path.move(to: edge.0)
			path.addLine(to: edge.1)
		  }
		}
		.stroke(theme.controlBorder, lineWidth: 1)
		.allowsHitTesting(false)
	  }

      if let peerViewport, !isCompact {
		let rect = logicalRectToView(peerViewport, viewSize: viewSize)
		Rectangle()
		  .stroke(theme.accent.opacity(0.55), lineWidth: 2)
		  .frame(width: max(0, rect.width), height: max(0, rect.height))
		  .position(x: rect.midX, y: rect.midY)
		  .allowsHitTesting(false)
	  }
	}
	.id(revision)
	.environment(\.layoutDirection, .leftToRight)
	.clipShape(RoundedRectangle(cornerRadius: isMaximized ? 0 : 14, style: .continuous))
	.overlay {
	  if !isMaximized {
		RoundedRectangle(cornerRadius: 14, style: .continuous)
		  .stroke(theme.controlBorder, lineWidth: 1)
	  }
	}
	.overlay(gestureLayer(viewSize: viewSize))
	// A stroke snapping to a shape: SwiftUI's own "snapped to a guide" tap,
	// which Skip plays on Android too (it needs the VIBRATE permission).
	.sensoryFeedback(.alignment, trigger: snapFeedbackCount)
	.overlay(alignment: .bottomTrailing) {
	  jumpToPeerButton(viewSize: viewSize)
	}
	.overlay(alignment: .bottomLeading) {
	  zoomControls
	}
	.boardCanvasIdentifier()
  }
  
  @ViewBuilder
	func gestureLayer(viewSize: CGSize) -> some View {
#if canImport(UIKit) && !os(Android)
	BoardGestureLayer(
	  allowPan: canPan(viewSize: viewSize),
	  isMoveMode: isMoveMode,
	  onDrawBegin: { viewPoint in
		if selectedTool == .eraser {
		  erase(at: viewPoint, viewSize: viewSize)
		  return
		}
		resetShapeSnap()
		guard mayStartStroke() else { return }
		let logical = viewToLogical(viewPoint, viewSize: viewSize)
		if selectedTool == .pen {
		  activeStroke = [logical]
		  notePenMoved(to: viewPoint, viewSize: viewSize)
		} else {
		  shapeStartLogical = logical
		  activeStroke = [logical]
		}
	  },
	  onDrawChanged: { viewPoint in
		if selectedTool == .eraser {
		  erase(at: viewPoint, viewSize: viewSize)
		  return
		}
		guard !isDrawGestureBlocked else { return }
		let logical = viewToLogical(viewPoint, viewSize: viewSize)
		if selectedTool == .pen {
		  guard !isActiveStrokeSnapped else { return }
		  activeStroke = activeStroke + [logical]
		  notePenMoved(to: viewPoint, viewSize: viewSize)
		} else if let start = shapeStartLogical {
		  activeStroke = shapePoints(from: start, to: logical, tool: selectedTool)
		}
	  },
	  onDrawEnded: {
		snapOnLiftIfAlways(viewSize: viewSize)
		resetShapeSnap()
		guard !isDrawGestureBlocked else {
		  isDrawGestureBlocked = false
		  return
		}
		let completed = activeStroke
		activeStroke.removeAll()
		shapeStartLogical = nil
		guard completed.count > 1 else { return }
		onStrokeFinished(completed)
	  },
	  onDrawCancelled: {
		resetShapeSnap()
		isDrawGestureBlocked = false
		activeStroke.removeAll()
		shapeStartLogical = nil
	  },
	  onPan: { translation in
		applyPan(translation: translation, viewSize: viewSize)
	  },
	  onPinch: { scale, center in
		applyPinch(scale: scale, center: center, viewSize: viewSize)
	  }
	)
#else
	Rectangle()
	  .fill(.clear)
	  .gesture(
		DragGesture(minimumDistance: 0)
		  .onChanged { value in
			guard !isPinching else { return }
			if isMoveMode {
			  let delta = CGSize(
				width: value.translation.width - lastMoveDragTranslation.width,
				height: value.translation.height - lastMoveDragTranslation.height
			  )
			  lastMoveDragTranslation = value.translation
			  applyPan(translation: delta, viewSize: viewSize)
			  return
			}

			if selectedTool == .eraser {
			  erase(at: value.location, viewSize: viewSize)
			  return
			}
			guard !isDrawGestureBlocked else { return }
			let isStarting = selectedTool == .pen ? activeStroke.isEmpty : shapeStartLogical == nil
			if isStarting && !mayStartStroke() { return }

			let clamped = CGPoint(
			  x: min(max(value.location.x, 0), viewSize.width),
			  y: min(max(value.location.y, 0), viewSize.height)
			)
			let logical = viewToLogical(clamped, viewSize: viewSize)
			if selectedTool == .pen {
			  if activeStroke.isEmpty {
				resetShapeSnap()
				activeStroke = [logical]
			  } else {
				guard !isActiveStrokeSnapped else { return }
				activeStroke = activeStroke + [logical]
			  }
			  notePenMoved(to: clamped, viewSize: viewSize)
			} else {
			  if shapeStartLogical == nil {
				shapeStartLogical = logical
				activeStroke = [logical]
			  } else if let start = shapeStartLogical {
				activeStroke = shapePoints(from: start, to: logical, tool: selectedTool)
			  }
			}
		  }
		  .onEnded { _ in
			lastMoveDragTranslation = .zero
			snapOnLiftIfAlways(viewSize: viewSize)
			resetShapeSnap()
			guard !isMoveMode else {
			  return
			}
			guard !isDrawGestureBlocked else {
			  isDrawGestureBlocked = false
			  return
			}

			let completed = activeStroke
			activeStroke.removeAll()
			shapeStartLogical = nil
			guard completed.count > 1 else { return }
			onStrokeFinished(completed)
		  }
	  )
	  .simultaneousGesture(
		MagnifyGesture()
		  .onChanged { value in
			if !isPinching {
			  // The first finger down already began a stroke; a pinch is not
			  // drawing, so drop it and let the drag's end commit nothing.
			  isPinching = true
			  lastPinchMagnification = 1
			  activeStroke.removeAll()
			  shapeStartLogical = nil
			  resetShapeSnap()
			  isDrawGestureBlocked = true
			}
			guard lastPinchMagnification > 0 else { return }
			let step = value.magnification / lastPinchMagnification
			lastPinchMagnification = value.magnification
			// SkipUI reports the fingers' centre, less this step's movement, as
			// `startLocation`: close enough to zoom about.
			applyPinch(scale: step, center: value.startLocation, viewSize: viewSize)
		  }
		  .onEnded { _ in
			isPinching = false
			lastPinchMagnification = 1
		  }
	  )
#endif
  }
  
  /// The board's edges, in view points, cut to the canvas. Only what is on
  /// screen is drawn: a shape reaching past the canvas would stretch the
  /// canvas's accessibility frame off screen with it.
  func visibleBoardEdges(viewSize: CGSize) -> [(CGPoint, CGPoint)] {
	let board = logicalRectToView(CGRect(origin: .zero, size: Self.logicalSize), viewSize: viewSize)
	let left = max(board.minX, 0), right = min(board.maxX, viewSize.width)
	let top = max(board.minY, 0), bottom = min(board.maxY, viewSize.height)
	guard left < right, top < bottom else { return [] }
	var edges: [(CGPoint, CGPoint)] = []
	if board.minX >= 0 { edges.append((CGPoint(x: board.minX, y: top), CGPoint(x: board.minX, y: bottom))) }
	if board.maxX <= viewSize.width { edges.append((CGPoint(x: board.maxX, y: top), CGPoint(x: board.maxX, y: bottom))) }
	if board.minY >= 0 { edges.append((CGPoint(x: left, y: board.minY), CGPoint(x: right, y: board.minY))) }
	if board.maxY <= viewSize.height { edges.append((CGPoint(x: left, y: board.maxY), CGPoint(x: right, y: board.maxY))) }
	return edges
  }

  // MARK: - Coordinate conversion
  
  func logicalToView(_ point: CGPoint, viewSize: CGSize) -> CGPoint {
	guard viewport.width > 0, viewport.height > 0 else { return .zero }
	return CGPoint(
	  x: (point.x - viewport.origin.x) * viewSize.width / viewport.width,
	  y: (point.y - viewport.origin.y) * viewSize.height / viewport.height
	)
  }
  
  func viewToLogical(_ point: CGPoint, viewSize: CGSize) -> CGPoint {
	guard viewSize.width > 0, viewSize.height > 0 else { return .zero }
	return CGPoint(
	  x: viewport.origin.x + point.x * viewport.width / viewSize.width,
	  y: viewport.origin.y + point.y * viewport.height / viewSize.height
	)
  }
  
  func logicalRectToView(_ rect: CGRect, viewSize: CGSize) -> CGRect {
	let topLeft = logicalToView(rect.origin, viewSize: viewSize)
	let bottomRight = logicalToView(CGPoint(x: rect.maxX, y: rect.maxY), viewSize: viewSize)
	return CGRect(
	  x: topLeft.x,
	  y: topLeft.y,
	  width: bottomRight.x - topLeft.x,
	  height: bottomRight.y - topLeft.y
	)
  }
  
  // MARK: - Viewport management
  
  func initializeViewportIfNeeded(viewSize: CGSize, force: Bool = false) {
	guard viewSize.width > 0, viewSize.height > 0 else { return }
	if viewportInitialized && !force { return }
	let isResize = viewportInitialized
	viewportInitialized = true
	
	let logical = Self.logicalSize
	let bounds = logicalBounds
	let viewAspect = viewSize.width / viewSize.height
	let boardAspect = logical.width / logical.height
	
	let viewportSize: CGSize
	if usesScrollableViewport(viewSize: viewSize) {
	  // Keep the visible board window smaller than the full board on both axes
	  // so move mode can pan vertically as well as horizontally.
	  let moveModeScale: CGFloat = 0.45
	  if viewAspect > boardAspect {
		viewportSize = CGSize(
		  width: logical.width * moveModeScale,
		  height: logical.width * moveModeScale / viewAspect
		)
	  } else {
		viewportSize = CGSize(
		  width: logical.height * moveModeScale * viewAspect,
		  height: logical.height * moveModeScale
		)
	  }
	} else {
	  // iPad / regular size class: show full board letterboxed.
	  if viewAspect > boardAspect {
		viewportSize = CGSize(width: logical.height * viewAspect, height: logical.height)
	  } else {
		viewportSize = CGSize(width: logical.width, height: logical.width / viewAspect)
	  }
	}
	baseViewportSize = viewportSize

	// A resize (maximize, rotation, the keyboard) keeps the zoom and the spot
	// being looked at; only the first layout places the board afresh.
	if isResize {
	  let size = CGSize(width: viewportSize.width / zoom, height: viewportSize.height / zoom)
	  viewport = clampedViewport(CGRect(
		x: viewport.midX - size.width / 2,
		y: viewport.midY - size.height / 2,
		width: size.width,
		height: size.height
	  ))
	  onViewportChanged(viewport)
	  return
	}
	
	let viewportOriginY: CGFloat = usesScrollableViewport(viewSize: viewSize)
	  ? bounds.minY
	  : (logical.height - viewportSize.height) / 2
	viewport = CGRect(
	  x: usesScrollableViewport(viewSize: viewSize)
		? bounds.midX - viewportSize.width / 2
		: (logical.width - viewportSize.width) / 2,
	  y: viewportOriginY,
	  width: viewportSize.width,
	  height: viewportSize.height
	)
	onViewportChanged(viewport)
  }

  /// The board pans wherever it is bigger than the window onto it: always on a
  /// phone, and on iPad once zoomed in.
  func canPan(viewSize: CGSize) -> Bool {
	usesScrollableViewport(viewSize: viewSize) || isZoomedIn
  }
  
  func applyPan(translation: CGSize, viewSize: CGSize) {
	guard canPan(viewSize: viewSize), viewSize.width > 0, viewSize.height > 0 else { return }
	let dxLogical = -translation.width * viewport.width / viewSize.width
	let dyLogical = -translation.height * viewport.height / viewSize.height
	let proposed = CGRect(
	  x: viewport.origin.x + dxLogical,
	  y: viewport.origin.y + dyLogical,
	  width: viewport.width,
	  height: viewport.height
	)
	viewport = clampedViewport(proposed)
	onViewportChanged(viewport)
  }
  
  func applyPinch(scale: CGFloat, center: CGPoint, viewSize: CGSize) {
	guard viewSize.width > 0, viewSize.height > 0, scale > 0 else { return }
	setZoom(zoom * scale, about: viewToLogical(center, viewSize: viewSize))
  }

  /// + and − zoom about the middle of what is on screen.
  func zoomByStep(zoomingIn: Bool) {
	let target = zoomingIn ? zoom * Self.zoomStep : zoom / Self.zoomStep
	setZoom(target, about: CGPoint(x: viewport.midX, y: viewport.midY))
  }

  /// Zooms to `target`, clamped to 25%–100%, keeping the board point under
  /// `focus` where it is on screen.
  func setZoom(_ target: CGFloat, about focus: CGPoint) {
	guard viewport.width > 0, viewport.height > 0 else { return }
	var newZoom = min(max(target, Self.minZoom), Self.maxZoom)
	if newZoom - Self.minZoom < Self.zoomTolerance { newZoom = Self.minZoom }
	if Self.maxZoom - newZoom < Self.zoomTolerance { newZoom = Self.maxZoom }

	let newSize = CGSize(width: baseViewportSize.width / newZoom, height: baseViewportSize.height / newZoom)
	let fractionX = (focus.x - viewport.origin.x) / viewport.width
	let fractionY = (focus.y - viewport.origin.y) / viewport.height
	zoom = newZoom
	viewport = clampedViewport(CGRect(
	  x: focus.x - fractionX * newSize.width,
	  y: focus.y - fractionY * newSize.height,
	  width: newSize.width,
	  height: newSize.height
	))
	// At or below the opening zoom on iPad there is nothing left to pan.
	if !isZoomedIn && !isCompact { isMoveMode = false }
	onViewportChanged(viewport)
  }
  
  /// Keeps the window on the board. On an axis where the window is at least
  /// as wide as the board (iPad as it opens, a phone zoomed far
  /// out) the board sits centred.
  func clampedViewport(_ rect: CGRect) -> CGRect {
	let bounds = logicalBounds
	var r = rect
	if r.width >= bounds.width {
	  r.origin.x = bounds.midX - r.width / 2
	} else {
	  r.origin.x = min(max(r.origin.x, bounds.minX), bounds.maxX - r.width)
	}
	if r.height >= bounds.height {
	  r.origin.y = bounds.midY - r.height / 2
	} else {
	  r.origin.y = min(max(r.origin.y, bounds.minY), bounds.maxY - r.height)
	}
	return r
  }
}

extension View {
  /// Names the board for UI tests. SkipUI has no `accessibilityElement`, so
  /// Android takes the identifier alone.
  @ViewBuilder
  func boardCanvasIdentifier() -> some View {
#if os(Android)
	self.accessibilityIdentifier("whiteboard_canvas")
#else
	self.accessibilityElement(children: .contain).accessibilityIdentifier("whiteboard_canvas")
#endif
  }
}

#if canImport(UIKit) && !os(Android)
private struct BoardGestureLayer: UIViewRepresentable {
  let allowPan: Bool
  let isMoveMode: Bool
  let onDrawBegin: (CGPoint) -> Void
  let onDrawChanged: (CGPoint) -> Void
  let onDrawEnded: () -> Void
  let onDrawCancelled: () -> Void
  let onPan: (CGSize) -> Void
  let onPinch: (CGFloat, CGPoint) -> Void
  
  func makeCoordinator() -> Coordinator {
	Coordinator(
	  onDrawBegin: onDrawBegin,
	  onDrawChanged: onDrawChanged,
	  onDrawEnded: onDrawEnded,
	  onDrawCancelled: onDrawCancelled,
	  onPan: onPan,
	  onPinch: onPinch
	)
  }
  
  func makeUIView(context: Context) -> UIView {
	let view = BoardGestureUIView()
	view.backgroundColor = .clear
	view.isMultipleTouchEnabled = true
	view.coordinator = context.coordinator
	
	let drawPan = UIPanGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handleDraw(_:)))
	drawPan.minimumNumberOfTouches = 1
	drawPan.maximumNumberOfTouches = 1
	drawPan.delegate = context.coordinator
	view.addGestureRecognizer(drawPan)
	context.coordinator.drawRecognizer = drawPan
	
	let twoFingerPan = UIPanGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handlePan(_:)))
	twoFingerPan.minimumNumberOfTouches = 2
	twoFingerPan.maximumNumberOfTouches = 2
	twoFingerPan.delegate = context.coordinator
	view.addGestureRecognizer(twoFingerPan)
	context.coordinator.panRecognizer = twoFingerPan
	
	let pinch = UIPinchGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handlePinch(_:)))
	pinch.delegate = context.coordinator
	view.addGestureRecognizer(pinch)
	context.coordinator.pinchRecognizer = pinch
	
	return view
  }
  
  func updateUIView(_ uiView: UIView, context: Context) {
	context.coordinator.allowPan = allowPan
	context.coordinator.isMoveMode = isMoveMode
	context.coordinator.onDrawBegin = onDrawBegin
	context.coordinator.onDrawChanged = onDrawChanged
	context.coordinator.onDrawEnded = onDrawEnded
	context.coordinator.onDrawCancelled = onDrawCancelled
	context.coordinator.onPan = onPan
	context.coordinator.onPinch = onPinch
	context.coordinator.panRecognizer?.isEnabled = allowPan
  }
  
  final class Coordinator: NSObject, UIGestureRecognizerDelegate {
	var allowPan: Bool = true
	var isMoveMode: Bool = false
	var onDrawBegin: (CGPoint) -> Void
	var onDrawChanged: (CGPoint) -> Void
	var onDrawEnded: () -> Void
	var onDrawCancelled: () -> Void
	var onPan: (CGSize) -> Void
	var onPinch: (CGFloat, CGPoint) -> Void
	weak var drawRecognizer: UIPanGestureRecognizer?
	weak var panRecognizer: UIPanGestureRecognizer?
	weak var pinchRecognizer: UIPinchGestureRecognizer?
	
	init(
	  onDrawBegin: @escaping (CGPoint) -> Void,
	  onDrawChanged: @escaping (CGPoint) -> Void,
	  onDrawEnded: @escaping () -> Void,
	  onDrawCancelled: @escaping () -> Void,
	  onPan: @escaping (CGSize) -> Void,
	  onPinch: @escaping (CGFloat, CGPoint) -> Void
	) {
	  self.onDrawBegin = onDrawBegin
	  self.onDrawChanged = onDrawChanged
	  self.onDrawEnded = onDrawEnded
	  self.onDrawCancelled = onDrawCancelled
	  self.onPan = onPan
	  self.onPinch = onPinch
	}
	
	@objc func handleDraw(_ gesture: UIPanGestureRecognizer) {
	  guard let view = gesture.view else { return }
	  if isMoveMode {
		switch gesture.state {
		  case .began:
			onDrawCancelled()
			gesture.setTranslation(.zero, in: view)
		  case .changed:
			guard allowPan else { return }
			let translation = gesture.translation(in: view)
			onPan(CGSize(width: translation.x, height: translation.y))
			gesture.setTranslation(.zero, in: view)
		  default:
			break
		}
		return
	  }
	  
	  let point = gesture.location(in: view)
	  switch gesture.state {
		case .began:
		  onDrawBegin(point)
		case .changed:
		  onDrawChanged(point)
		case .ended:
		  onDrawEnded()
		case .cancelled, .failed:
		  onDrawCancelled()
		default:
		  break
	  }
	}
	
	@objc func handlePan(_ gesture: UIPanGestureRecognizer) {
	  guard allowPan, let view = gesture.view else { return }
	  switch gesture.state {
		case .changed:
		  let translation = gesture.translation(in: view)
		  onPan(CGSize(width: translation.x, height: translation.y))
		  gesture.setTranslation(.zero, in: view)
		default:
		  break
	  }
	}
	
	@objc func handlePinch(_ gesture: UIPinchGestureRecognizer) {
	  guard let view = gesture.view else { return }
	  switch gesture.state {
		case .changed:
		  let center = gesture.location(in: view)
		  onPinch(gesture.scale, center)
		  gesture.scale = 1.0
		default:
		  break
	  }
	}
	
	func gestureRecognizer(
	  _ gestureRecognizer: UIGestureRecognizer,
	  shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer
	) -> Bool {
	  // Allow 2-finger pan and pinch to fire together; keep draw exclusive.
	  if gestureRecognizer === drawRecognizer || other === drawRecognizer {
		return false
	  }
	  return true
	}
  }
}

private final class BoardGestureUIView: UIView {
  weak var coordinator: BoardGestureLayer.Coordinator?
}
#endif
