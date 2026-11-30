// GroupFactory: app.js から既存の依存関係を受け取る。
// ローカルファイル起動を維持するため classic script として読み込む。
const createWhiteBoardGroupFactory = (fabric, ShapeFactory, getDropPoint, getGroupOptions) => {
    // ========================================
    // GroupFactory
    // 図形にテキストを追加した図形グループ作成
    // ========================================
    class GroupFactory {
      static create(shapes){
        shapes.forEach(o => o.set({ objectCaching:false, globalCompositeOperation:'source-over' }));

        const dropPoint = getDropPoint();
        const labelText = ShapeFactory.textInnterRect();
        const group = new fabric.Group([...shapes, labelText], { ...getGroupOptions(), left: dropPoint.x, top: dropPoint.y, globalCompositeOperation:'source-over' });
        group._label = labelText;

        this.center(group);

        return group;
      }

      static center(group) {
        if (!group || !group._label) return;
        const br = group.getBoundingRect(true, true);
        const centerCanvas = new fabric.Point(br.left + br.width/2, br.top + br.height/2);
        const m  = group.calcTransformMatrix();
        const im = fabric.util.invertTransform(m);
        const centerLocal = fabric.util.transformPoint(centerCanvas, im);
        group._label.set({ originX:'center', originY:'center', left:centerLocal.x, top:centerLocal.y, textAlign:'center' });
        group.setCoords();
      }
    }
    return GroupFactory;
};
