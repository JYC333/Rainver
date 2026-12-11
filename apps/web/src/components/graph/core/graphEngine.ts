// G6's default entry installs every plugin and layout. Load the renderer only for a nonempty graph.
import {
  Circle, Rect, Line, register, ClickSelect, DragCanvas, ZoomCanvas, DragElement, DragElementForce, HoverActivate,
  CircularLayout, ConcentricLayout, RadialLayout, ForceLayout, D3ForceLayout, GridLayout,
} from '@antv/g6/esm/exports.js'
import { light } from '@antv/g6/esm/themes/light.js'
import { UpdateRelatedEdge } from '@antv/g6/esm/transforms/update-related-edge.js'
import { CollapseExpandNode } from '@antv/g6/esm/transforms/collapse-expand-node.js'
import { CollapseExpandCombo } from '@antv/g6/esm/transforms/collapse-expand-combo.js'
import { GetEdgeActualEnds } from '@antv/g6/esm/transforms/get-edge-actual-ends.js'
import { ArrangeDrawOrder } from '@antv/g6/esm/transforms/arrange-draw-order.js'

export { Graph } from '@antv/g6/esm/exports.js'

register('node', 'circle', Circle)
register('node', 'rect', Rect)

register('edge', 'line', Line)

register('theme', 'light', light)

register('behavior', 'click-select', ClickSelect)
register('behavior', 'drag-canvas', DragCanvas)
register('behavior', 'zoom-canvas', ZoomCanvas)
register('behavior', 'drag-element', DragElement)
register('behavior', 'drag-element-force', DragElementForce)
register('behavior', 'hover-activate', HoverActivate)

register('transform', 'update-related-edges', UpdateRelatedEdge)
register('transform', 'collapse-expand-node', CollapseExpandNode)
register('transform', 'collapse-expand-combo', CollapseExpandCombo)
register('transform', 'get-edge-actual-ends', GetEdgeActualEnds)
register('transform', 'arrange-draw-order', ArrangeDrawOrder)

register('layout', 'circular', CircularLayout)
register('layout', 'concentric', ConcentricLayout)
register('layout', 'radial', RadialLayout)
register('layout', 'force', ForceLayout)
register('layout', 'd3-force', D3ForceLayout)
register('layout', 'grid', GridLayout)
