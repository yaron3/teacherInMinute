// SwiftUI alone, as WhiteboardView does: on Android SkipSwiftUI has a CGPoint
// of its own, distinct from Foundation's, and the board's points are those.
// Importing Foundation as well makes the name ambiguous there.
import SwiftUI

/// Turns a hand-drawn stroke into the clean shape it was aiming at: a straight
/// line, a circle or ellipse, a triangle, a rectangle or another four-sided
/// figure. Anything it does not recognise comes back nil and stays ink.
///
/// Points are in board (logical) units. Every threshold is a ratio of the
/// stroke's own size, except the two passed in, which depend on how far the
/// board is zoomed and so are worked out by the caller from screen points.
enum BoardShapeRecognizer {
  enum Kind: Equatable {
    case line, circle, ellipse, triangle, rectangle, quadrilateral
    /// √: a tick down, a rise, and a level line over the radicand.
    case squareRoot
    /// Two straight arms meeting at a corner: ∠, an angle between two lines,
    /// < and >.
    case angle
  }

  struct Shape: Equatable {
    let kind: Kind
    let points: [CGPoint]
  }

  /// A stroke is a line when no point of it strays from the straight line
  /// between its ends by more than this share of that line's length. Measured
  /// against the chord, not the length travelled, because a finger's tremor
  /// adds length to every stroke without bending it.
  static let straightness: CGFloat = 0.06
  /// A stroke is closed when its ends meet within this share of its length.
  static let closure: CGFloat = 0.22
  /// How far each point may stray from a fitted ellipse, as a share of its
  /// radius on average.
  static let ellipseSpread: CGFloat = 0.11
  /// Radii within this share of each other make the ellipse a circle.
  static let circleAspect: CGFloat = 0.18
  /// A line within this many degrees of 0°, 45°, 90°… turns onto it.
  static let angleSnapDegrees: Double = 7
  /// The edges of a rectangle may each be this many degrees off level or
  /// upright.
  static let rectangleEdgeDegrees: Double = 10
  /// Corner detection keeps a bend sharper than this share of the shape's size.
  static let cornerTolerance: CGFloat = 0.07
  /// How many points the board uses to draw a circle or ellipse, the same as
  /// the circle tool.
  static let ellipseSegments = 48

  /// - Parameters:
  ///   - points: The stroke as drawn.
  ///   - anchors: Corners already on the board, which a new corner landing
  ///     within `joinRadius` takes the place of.
  ///   - joinRadius: In board units: about a fingertip on screen.
  ///   - minimumSize: In board units: strokes smaller than this are left alone.
  ///   - tremble: In board units: how far a steady finger still wanders. A
  ///     stroke may stray this far from straight whatever its length, so the
  ///     short bars of = and + still count as lines.
  static func recognize(
    _ points: [CGPoint],
    anchors: [CGPoint] = [],
    joinRadius: CGFloat = 0,
    minimumSize: CGFloat = 0,
    tremble: CGFloat = 0
  ) -> Shape? {
    guard points.count >= 2 else { return nil }
    let length = pathLength(points)
    guard length > 0, let box = bounds(of: points) else { return nil }
    let size = max(box.width, box.height)
    guard size >= minimumSize else { return nil }

    let first = points[0]
    let last = points[points.count - 1]
    let chord = distance(first, last)

    if isStraight(points, chord: chord, floor: tremble) {
      let start = join(first, anchors: anchors, radius: joinRadius)
      let end = join(snapAngle(from: start, to: last), anchors: anchors, radius: joinRadius)
      return Shape(kind: .line, points: [start, end])
    }

    guard chord <= closure * length else {
      return fitOpenSign(points, size: size, anchors: anchors, joinRadius: joinRadius, tremble: tremble)
    }

    if let ellipse = fitEllipse(points, box: box) {
      return ellipse
    }
    return fitPolygon(points, size: size, anchors: anchors, joinRadius: joinRadius)
  }

  static func isStraight(_ points: [CGPoint], chord: CGFloat, tolerance: CGFloat = straightness, floor: CGFloat = 0) -> Bool {
    guard chord > 0 else { return false }
    let first = points[0]
    let last = points[points.count - 1]
    let limit = max(tolerance * chord, floor)
    let limitSquared = limit * limit
    for point in points where squaredDistance(from: point, toSegment: first, last) > limitSquared {
      return false
    }
    return true
  }

  // MARK: - Open signs

  /// The overline of a √ may be this many degrees off level.
  static let overlineDegrees: Double = 20
  /// An angle's corner must be sharper than this; a wider bend is a curve
  /// that happened to simplify to two segments.
  static let maximumAngleDegrees: Double = 160
  /// Each arm of an angle is at least this share of the stroke's size, so a
  /// line with a flick at its end is not taken for one.
  static let minimumArmShare: CGFloat = 0.2

  /// A stroke whose ends do not meet: a square root sign or an angle.
  static func fitOpenSign(_ points: [CGPoint], size: CGFloat, anchors: [CGPoint], joinRadius: CGFloat, tremble: CGFloat) -> Shape? {
    let corners = simplify(points, tolerance: cornerTolerance * size)
    if let root = fitSquareRoot(corners) {
      return root
    }
    if corners.count == 3, armsAreStraight(points, vertex: corners[1], tremble: tremble) {
      return fitAngle(corners, size: size, anchors: anchors, joinRadius: joinRadius)
    }
    return nil
  }

  /// A gentle curve also simplifies to two segments; an angle's arms are
  /// straight on both sides of the corner.
  static let armStraightness: CGFloat = 0.08

  static func armsAreStraight(_ points: [CGPoint], vertex: CGPoint, tremble: CGFloat) -> Bool {
    guard let index = points.firstIndex(where: { $0 == vertex }),
          index > 0, index < points.count - 1 else { return false }
    let before = Array(points[...index])
    let after = Array(points[index...])
    return isStraight(before, chord: distance(before[0], vertex), tolerance: armStraightness, floor: tremble)
      && isStraight(after, chord: distance(vertex, after[after.count - 1]), tolerance: armStraightness, floor: tremble)
  }

  /// √, as handwriting draws it in one stroke: down to the bottom of the tick,
  /// up to the top, then right along the overline. A short lead-in before the
  /// tick is allowed. The clean sign keeps those corners and makes the
  /// overline level.
  static func fitSquareRoot(_ corners: [CGPoint]) -> Shape? {
    guard corners.count == 4 || corners.count == 5 else { return nil }
    let n = corners.count
    let start = corners[n - 4]
    let bottom = corners[n - 3]
    let top = corners[n - 2]
    let end = corners[n - 1]
    // Screen y grows downwards.
    let tickGoesDown = bottom.y > start.y && bottom.x >= start.x - distance(start, bottom) * 0.5
    let riseGoesUp = top.y < bottom.y && top.x > bottom.x && top.y < start.y
    let overline = Double(end.y - top.y) / Double(max(end.x - top.x, 0.0001))
    let overlineIsLevel = end.x > top.x && abs(atan(overline)) <= overlineDegrees * Double.pi / 180
    let overlineIsLong = (end.x - top.x) >= distance(start, bottom)
    guard tickGoesDown, riseGoesUp, overlineIsLevel, overlineIsLong else { return nil }
    if n == 5 {
      // A lead-in rises into the tick; anything else is not a root sign.
      let lead = corners[0]
      guard lead.y > start.y, lead.x < start.x else { return nil }
    }
    var clean = Array(corners.dropLast())
    clean.append(CGPoint(x: end.x, y: top.y))
    return Shape(kind: .squareRoot, points: clean)
  }

  /// Two straight arms from one corner. Each arm turns onto 0°, 45°, 90°…
  /// when close to it, and lands on a corner already on the board when near
  /// one, so an angle can be marked between two lines already drawn.
  static func fitAngle(_ corners: [CGPoint], size: CGFloat, anchors: [CGPoint], joinRadius: CGFloat) -> Shape? {
    guard corners.count == 3 else { return nil }
    let vertex = join(corners[1], anchors: anchors, radius: joinRadius)
    let armA = corners[0]
    let armB = corners[2]
    let lengthA = distance(vertex, armA)
    let lengthB = distance(vertex, armB)
    guard lengthA >= minimumArmShare * size, lengthB >= minimumArmShare * size else { return nil }
    let ax = Double(armA.x - vertex.x), ay = Double(armA.y - vertex.y)
    let bx = Double(armB.x - vertex.x), by = Double(armB.y - vertex.y)
    let cosine = (ax * bx + ay * by) / (Double(lengthA) * Double(lengthB))
    let degrees = acos(max(-1, min(1, cosine))) * 180 / Double.pi
    guard degrees <= maximumAngleDegrees else { return nil }
    let a = join(snapAngle(from: vertex, to: armA), anchors: anchors, radius: joinRadius)
    let b = join(snapAngle(from: vertex, to: armB), anchors: anchors, radius: joinRadius)
    return Shape(kind: .angle, points: [a, vertex, b])
  }

  // MARK: - Ellipse

  static func fitEllipse(_ points: [CGPoint], box: CGRect) -> Shape? {
    let rx = box.width / 2
    let ry = box.height / 2
    guard rx > 0, ry > 0 else { return nil }
    let cx = box.midX
    let cy = box.midY
    var sum: CGFloat = 0
    var sumSquares: CGFloat = 0
    for point in points {
      let nx = (point.x - cx) / rx
      let ny = (point.y - cy) / ry
      let r = (nx * nx + ny * ny).squareRoot()
      sum += r
      sumSquares += r * r
    }
    let count = CGFloat(points.count)
    let mean = sum / count
    let spread = max(0, sumSquares / count - mean * mean).squareRoot()
    guard spread <= ellipseSpread else { return nil }

    // A shape with sharp corners has points far from the ellipse at the
    // corners and close to it between, and can still average out under the
    // spread. Its corners give it away.
    let corners = closedCorners(points, tolerance: cornerTolerance * max(box.width, box.height))
    guard corners.count > 4 || corners.count < 3 else { return nil }

    let isCircle = abs(rx - ry) / max(rx, ry) <= circleAspect
    let radiusX = isCircle ? (rx + ry) / 2 : rx
    let radiusY = isCircle ? (rx + ry) / 2 : ry
    var outline: [CGPoint] = []
    for i in 0...ellipseSegments {
      let theta = Double(i) * 2 * Double.pi / Double(ellipseSegments)
      outline.append(CGPoint(x: cx + radiusX * CGFloat(cos(theta)), y: cy + radiusY * CGFloat(sin(theta))))
    }
    return Shape(kind: isCircle ? .circle : .ellipse, points: outline)
  }

  // MARK: - Polygon

  static func fitPolygon(_ points: [CGPoint], size: CGFloat, anchors: [CGPoint], joinRadius: CGFloat) -> Shape? {
    let corners = closedCorners(points, tolerance: cornerTolerance * size)
    guard corners.count == 3 || corners.count == 4 else { return nil }

    if corners.count == 4, let rectangle = axisAlignedRectangle(corners) {
      let joined = rectangle.map { join($0, anchors: anchors, radius: joinRadius) }
      return Shape(kind: .rectangle, points: joined + [joined[0]])
    }
    let joined = corners.map { join($0, anchors: anchors, radius: joinRadius) }
    return Shape(kind: corners.count == 3 ? .triangle : .quadrilateral, points: joined + [joined[0]])
  }

  /// The corners of a closed stroke. The stroke is simplified from its point
  /// farthest from where it starts, so a corner drawn at the pen-down point is
  /// found like any other.
  static func closedCorners(_ points: [CGPoint], tolerance: CGFloat) -> [CGPoint] {
    guard points.count >= 3 else { return points }
    var farthestIndex = 0
    var farthest: CGFloat = 0
    for (index, point) in points.enumerated() {
      let d = distance(point, points[0])
      if d > farthest {
        farthest = d
        farthestIndex = index
      }
    }
    guard farthestIndex > 0 else { return [] }
    // Two halves: start → farthest and farthest → start, closing the loop.
    let firstHalf = Array(points[0...farthestIndex])
    var secondHalf = Array(points[farthestIndex...])
    secondHalf.append(points[0])
    let a = simplify(firstHalf, tolerance: tolerance)
    let b = simplify(secondHalf, tolerance: tolerance)
    var corners = Array(a.dropLast()) + Array(b.dropLast())
    // The pen-down point is only a corner if the stroke bends there.
    if corners.count > 3 {
      let previous = corners[corners.count - 1]
      let next = corners[1]
      if squaredDistance(from: corners[0], toSegment: previous, next) <= tolerance * tolerance {
        corners.removeFirst()
      }
    }
    return corners
  }

  /// Ramer–Douglas–Peucker: keeps the points where the stroke bends by more
  /// than `tolerance`, always keeping both ends.
  static func simplify(_ points: [CGPoint], tolerance: CGFloat) -> [CGPoint] {
    guard points.count > 2 else { return points }
    let first = points[0]
    let last = points[points.count - 1]
    var farthest: CGFloat = 0
    var index = 0
    for i in 1..<(points.count - 1) {
      let d = squaredDistance(from: points[i], toSegment: first, last)
      if d > farthest {
        farthest = d
        index = i
      }
    }
    guard farthest > tolerance * tolerance else { return [first, last] }
    let left = simplify(Array(points[0...index]), tolerance: tolerance)
    let right = simplify(Array(points[index...]), tolerance: tolerance)
    return Array(left.dropLast()) + right
  }

  /// Four corners whose edges all run close to level or upright become an
  /// exact rectangle, each side placed at the average of the two corners
  /// on it.
  static func axisAlignedRectangle(_ corners: [CGPoint]) -> [CGPoint]? {
    guard corners.count == 4 else { return nil }
    let limit = rectangleEdgeDegrees * Double.pi / 180
    for i in 0..<4 {
      let a = corners[i]
      let b = corners[(i + 1) % 4]
      let angle = atan2(Double(b.y - a.y), Double(b.x - a.x))
      let quarter = Double.pi / 2
      let offset = abs(angle - (angle / quarter).rounded() * quarter)
      if offset > limit { return nil }
    }
    let xs = corners.map(\.x).sorted()
    let ys = corners.map(\.y).sorted()
    let left = (xs[0] + xs[1]) / 2
    let right = (xs[2] + xs[3]) / 2
    let top = (ys[0] + ys[1]) / 2
    let bottom = (ys[2] + ys[3]) / 2
    guard right > left, bottom > top else { return nil }
    return [
      CGPoint(x: left, y: top),
      CGPoint(x: right, y: top),
      CGPoint(x: right, y: bottom),
      CGPoint(x: left, y: bottom)
    ]
  }

  // MARK: - Snapping

  /// Turns the line from `start` to `end` onto the nearest multiple of 45°
  /// when it is already close, keeping its length.
  static func snapAngle(from start: CGPoint, to end: CGPoint) -> CGPoint {
    let dx = Double(end.x - start.x)
    let dy = Double(end.y - start.y)
    let length = (dx * dx + dy * dy).squareRoot()
    guard length > 0 else { return end }
    let angle = atan2(dy, dx)
    let step = Double.pi / 4
    let snapped = (angle / step).rounded() * step
    guard abs(angle - snapped) <= angleSnapDegrees * Double.pi / 180 else { return end }
    return CGPoint(x: start.x + CGFloat(length * cos(snapped)), y: start.y + CGFloat(length * sin(snapped)))
  }

  /// The nearest anchor within `radius`, or the point itself.
  static func join(_ point: CGPoint, anchors: [CGPoint], radius: CGFloat) -> CGPoint {
    guard radius > 0 else { return point }
    var best = point
    var bestDistance = radius
    for anchor in anchors {
      let d = distance(point, anchor)
      if d <= bestDistance {
        bestDistance = d
        best = anchor
      }
    }
    return best
  }

  /// The corners on the board a new shape may join: both ends of every stroke,
  /// and every point of the few-point strokes that lines and polygons are
  /// stored as. A freehand stroke's middle and a circle's outline are left
  /// out, so a shape is not pulled onto handwriting.
  static func anchors(in strokes: [[CGPoint]]) -> [CGPoint] {
    var result: [CGPoint] = []
    for stroke in strokes {
      guard let first = stroke.first, let last = stroke.last else { continue }
      if stroke.count <= 6 {
        result.append(contentsOf: stroke)
      } else {
        result.append(first)
        result.append(last)
      }
    }
    return result
  }

  // MARK: - Geometry

  static func distance(_ a: CGPoint, _ b: CGPoint) -> CGFloat {
    let dx = a.x - b.x
    let dy = a.y - b.y
    return (dx * dx + dy * dy).squareRoot()
  }

  static func pathLength(_ points: [CGPoint]) -> CGFloat {
    var total: CGFloat = 0
    for i in 1..<points.count {
      total += distance(points[i - 1], points[i])
    }
    return total
  }

  static func bounds(of points: [CGPoint]) -> CGRect? {
    guard let first = points.first else { return nil }
    var minX = first.x, maxX = first.x, minY = first.y, maxY = first.y
    for point in points {
      minX = min(minX, point.x)
      maxX = max(maxX, point.x)
      minY = min(minY, point.y)
      maxY = max(maxY, point.y)
    }
    return CGRect(x: minX, y: minY, width: maxX - minX, height: maxY - minY)
  }

  static func squaredDistance(from point: CGPoint, toSegment a: CGPoint, _ b: CGPoint) -> CGFloat {
    let dx = b.x - a.x
    let dy = b.y - a.y
    let lengthSquared = dx * dx + dy * dy
    var t: CGFloat = 0
    if lengthSquared > 0 {
      t = max(0, min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared))
    }
    let cx = a.x + t * dx - point.x
    let cy = a.y + t * dy - point.y
    return cx * cx + cy * cy
  }
}
